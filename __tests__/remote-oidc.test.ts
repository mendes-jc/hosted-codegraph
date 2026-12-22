// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { resolveServerProfile, writeServerProfile, type ServerProfile } from '../src/remote/server-profile';
import { TokenProvider, deviceLogin, AuthRequiredError, credentialsPath } from '../src/remote/oidc-client';
import { writeGlobalConfig, readGlobalConfig } from '../src/setup/global-config';
import { resolveConnectionProfile } from '../src/db/connection-profile';
import { startOidcFixture, type OidcFixture } from './helpers/oidc-fixture';

let idp: OidcFixture;
let xdg: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  idp = await startOidcFixture();
});
afterAll(async () => {
  await idp.close();
});
beforeEach(() => {
  xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-oidc-'));
  env = { XDG_CONFIG_HOME: xdg, APPDATA: xdg };
});
afterEach(() => {
  fs.rmSync(xdg, { recursive: true, force: true });
});

function json(res: import('http').ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

const profile = (): ServerProfile => ({ url: 'https://cg.example', issuer: idp.issuer, clientId: 'spannercg-cli' });

describe('server profile', () => {
  it('env profile wins over file; secret never read from file', () => {
    writeServerProfile({ url: 'https://file.example', issuer: 'https://kc/realms/a', clientId: 'cli' }, env);
    // a secret smuggled into the file is ignored
    const cfg = path.join(xdg, 'spannercg', 'config.json');
    const raw = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    raw.server.clientSecret = 'from-file';
    fs.writeFileSync(cfg, JSON.stringify(raw));
    expect(resolveServerProfile(env)).toEqual({ url: 'https://file.example', issuer: 'https://kc/realms/a', clientId: 'cli' });
    const withEnv = {
      ...env,
      SPANNERCG_SERVER_URL: 'https://env.example',
      SPANNERCG_OIDC_ISSUER: 'https://kc/realms/b',
      SPANNERCG_OIDC_CLIENT_ID: 'ci',
      SPANNERCG_OIDC_CLIENT_SECRET: 's3cret',
    };
    expect(resolveServerProfile(withEnv)).toEqual({ url: 'https://env.example', issuer: 'https://kc/realms/b', clientId: 'ci', clientSecret: 's3cret' });
  });

  it('env URL without issuer/client id is an error naming the missing vars', () => {
    expect(() => resolveServerProfile({ ...env, SPANNERCG_SERVER_URL: 'https://x' })).toThrow(/SPANNERCG_OIDC_ISSUER.*SPANNERCG_OIDC_CLIENT_ID/);
  });

  it('no profile → null', () => {
    expect(resolveServerProfile(env)).toBeNull();
  });

  it('writeServerProfile preserves existing Spanner keys, and Spanner writes preserve the server block', () => {
    writeGlobalConfig({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'reg' }, env);
    writeServerProfile({ url: 'https://cg.example', issuer: 'https://kc/realms/a', clientId: 'cli' }, env);
    expect(readGlobalConfig(env)).toMatchObject({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'reg' });
    writeGlobalConfig({ backend: 'omni', endpoint: 'localhost:15001' }, env);
    expect(resolveServerProfile(env)?.url).toBe('https://cg.example');
  });

  it('resolveConnectionProfile() stays null with only a server block (index/sync stay local)', () => {
    writeServerProfile({ url: 'https://cg.example', issuer: 'https://kc/realms/a', clientId: 'cli' }, env);
    expect(resolveConnectionProfile(env)).toBeNull();
  });
});

describe('TokenProvider / deviceLogin', () => {
  it('device login stores the refresh token with mode 0600, then getAccessToken refreshes with it', async () => {
    let polls = 0;
    idp.setHandler('/auth/device', (body, res) => {
      expect(body.get('client_id')).toBe('spannercg-cli');
      json(res, 200, { device_code: 'dc-1', user_code: 'ABCD-EFGH', verification_uri_complete: 'https://kc/device?code=ABCD-EFGH', interval: 0, expires_in: 60 });
    });
    idp.setHandler('/openid-connect/token', (body, res) => {
      if (body.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
        polls++;
        if (polls === 1) return json(res, 400, { error: 'authorization_pending' });
        if (polls === 2) return json(res, 400, { error: 'slow_down' });
        return json(res, 200, { access_token: 'at-device', refresh_token: 'rt-1', expires_in: 300 });
      }
      if (body.get('grant_type') === 'refresh_token') {
        expect(body.get('refresh_token')).toBe('rt-1');
        return json(res, 200, { access_token: 'at-refreshed', refresh_token: 'rt-2', expires_in: 300 });
      }
      json(res, 400, { error: 'unsupported_grant_type' });
    });
    const prompts: string[] = [];
    await deviceLogin(profile(), (uri, code) => prompts.push(`${uri} ${code}`), { env, minIntervalMs: 1, slowDownMs: 1 });
    expect(prompts).toEqual(['https://kc/device?code=ABCD-EFGH ABCD-EFGH']);
    expect(polls).toBe(3);
    const cp = credentialsPath(env);
    expect(fs.statSync(cp).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(cp, 'utf8')).toContain('rt-1');
    expect(fs.readFileSync(cp, 'utf8')).not.toContain('at-device');

    const tp = new TokenProvider(profile(), { env });
    expect(await tp.getAccessToken()).toBe('at-refreshed');
    expect(fs.readFileSync(cp, 'utf8')).toContain('rt-2'); // rotated refresh token persisted
  });

  it('device login: access_denied → clear error', async () => {
    idp.setHandler('/auth/device', (_b, res) => json(res, 200, { device_code: 'dc', user_code: 'X', verification_uri: 'https://kc/device', interval: 0, expires_in: 60 }));
    idp.setHandler('/openid-connect/token', (_b, res) => json(res, 400, { error: 'access_denied' }));
    await expect(deviceLogin(profile(), () => undefined, { env, minIntervalMs: 1 })).rejects.toThrow(/denied/i);
  });

  it('client credentials path never writes credentials.json', async () => {
    idp.setHandler('/openid-connect/token', (body, res) => {
      expect(body.get('grant_type')).toBe('client_credentials');
      expect(body.get('client_secret')).toBe('s3cret');
      json(res, 200, { access_token: 'at-ci', expires_in: 300 });
    });
    const tp = new TokenProvider({ ...profile(), clientId: 'spannercg-ci', clientSecret: 's3cret' }, { env });
    expect(await tp.getAccessToken()).toBe('at-ci');
    expect(fs.existsSync(credentialsPath(env))).toBe(false);
  });

  it('invalid_grant on refresh → AuthRequiredError mentioning spannercg login (Review Focus 3)', async () => {
    fs.mkdirSync(path.dirname(credentialsPath(env)), { recursive: true });
    fs.writeFileSync(credentialsPath(env), JSON.stringify({ [`${idp.issuer} spannercg-cli`]: { refresh_token: 'rt-secret-value-123' } }), { mode: 0o600 });
    idp.setHandler('/openid-connect/token', (_b, res) => json(res, 400, { error: 'invalid_grant', error_description: 'Token is not active' }));
    const tp = new TokenProvider(profile(), { env, raceGraceMs: 10 });
    const err = await tp.getAccessToken().catch((e) => e);
    expect(err).toBeInstanceOf(AuthRequiredError);
    expect(err.message).toContain('spannercg login');
    expect(err.message).toContain('https://cg.example');
    expect(err.message).not.toContain('rt-secret-value-123');
  });

  it('two processes refreshing a rotating refresh token at once: neither loses the login', async () => {
    fs.mkdirSync(path.dirname(credentialsPath(env)), { recursive: true });
    fs.writeFileSync(credentialsPath(env), JSON.stringify({ [`${idp.issuer} spannercg-cli`]: { refresh_token: 'rt-1' } }), { mode: 0o600 });
    // Keycloak "Revoke Refresh Token": each refresh token works exactly once.
    const valid = new Set(['rt-1']);
    let n = 1;
    idp.setHandler('/openid-connect/token', (body, res) => {
      const rt = body.get('refresh_token')!;
      if (!valid.delete(rt)) return json(res, 400, { error: 'invalid_grant', error_description: 'Maximum allowed refresh token reuse exceeded' });
      const next = `rt-${++n}`;
      valid.add(next);
      setTimeout(() => json(res, 200, { access_token: `at-${n}`, refresh_token: next, expires_in: 300 }), 60); // winner is slow to answer
    });
    const a = new TokenProvider(profile(), { env, raceGraceMs: 300 });
    const b = new TokenProvider(profile(), { env, raceGraceMs: 300 });
    const [ta, tb] = await Promise.all([a.getAccessToken(), b.getAccessToken()]);
    expect(ta).toMatch(/^at-/);
    expect(tb).toMatch(/^at-/);
    const stored = JSON.parse(fs.readFileSync(credentialsPath(env), 'utf8'))[`${idp.issuer} spannercg-cli`].refresh_token;
    expect(valid.has(stored)).toBe(true); // the file holds a refresh token that still works
  });

  it('invalid_grant clears only the token that was sent; a newer one written meanwhile is kept', async () => {
    fs.mkdirSync(path.dirname(credentialsPath(env)), { recursive: true });
    const key = `${idp.issuer} spannercg-cli`;
    fs.writeFileSync(credentialsPath(env), JSON.stringify({ [key]: { refresh_token: 'rt-old' } }), { mode: 0o600 });
    idp.setHandler('/openid-connect/token', (body, res) => {
      if (body.get('refresh_token') === 'rt-old') {
        // another process logs in again while this refresh is in flight
        fs.writeFileSync(credentialsPath(env), JSON.stringify({ [key]: { refresh_token: 'rt-fresh' } }), { mode: 0o600 });
        return json(res, 400, { error: 'invalid_grant' });
      }
      json(res, 200, { access_token: 'at-fresh', refresh_token: 'rt-fresh-2', expires_in: 300 });
    });
    const tp = new TokenProvider(profile(), { env, raceGraceMs: 10 });
    expect(await tp.getAccessToken()).toBe('at-fresh');
  });

  it('invalid_grant with an unchanged stored token removes it', async () => {
    fs.mkdirSync(path.dirname(credentialsPath(env)), { recursive: true });
    fs.writeFileSync(credentialsPath(env), JSON.stringify({ [`${idp.issuer} spannercg-cli`]: { refresh_token: 'rt-dead' } }), { mode: 0o600 });
    idp.setHandler('/openid-connect/token', (_b, res) => json(res, 400, { error: 'invalid_grant' }));
    const err = await new TokenProvider(profile(), { env, raceGraceMs: 10 }).getAccessToken().catch((e) => e);
    expect(err).toBeInstanceOf(AuthRequiredError);
    expect(fs.readFileSync(credentialsPath(env), 'utf8')).not.toContain('rt-dead');
  });

  it('unauthorized_client is a configuration error: the login is kept and the message names the client', async () => {
    fs.mkdirSync(path.dirname(credentialsPath(env)), { recursive: true });
    fs.writeFileSync(credentialsPath(env), JSON.stringify({ [`${idp.issuer} spannercg-cli`]: { refresh_token: 'rt-keep' } }), { mode: 0o600 });
    idp.setHandler('/openid-connect/token', (_b, res) => json(res, 400, { error: 'unauthorized_client' }));
    const err = await new TokenProvider(profile(), { env, raceGraceMs: 10 }).getAccessToken().catch((e) => e);
    expect(err).not.toBeInstanceOf(AuthRequiredError);
    expect(err.message).toContain('spannercg-cli');
    expect(fs.readFileSync(credentialsPath(env), 'utf8')).toContain('rt-keep');
  });

  it('no stored login → AuthRequiredError', async () => {
    const err = await new TokenProvider(profile(), { env }).getAccessToken().catch((e) => e);
    expect(err).toBeInstanceOf(AuthRequiredError);
  });

  it('access token reused until near expiry', async () => {
    let calls = 0;
    idp.setHandler('/openid-connect/token', (_b, res) => {
      calls++;
      json(res, 200, { access_token: `at-${calls}`, expires_in: 300 });
    });
    const tp = new TokenProvider({ ...profile(), clientSecret: 's' }, { env });
    expect(await tp.getAccessToken()).toBe('at-1');
    expect(await tp.getAccessToken()).toBe('at-1');
    expect(calls).toBe(1);
    const short = new TokenProvider({ ...profile(), clientSecret: 's' }, { env });
    idp.setHandler('/openid-connect/token', (_b, res) => {
      calls++;
      json(res, 200, { access_token: `at-${calls}`, expires_in: 20 }); // inside the 30s margin
    });
    const a = await short.getAccessToken();
    const b = await short.getAccessToken();
    expect(a).not.toBe(b);
  });

  it('concurrent getAccessToken calls share one token request', async () => {
    let calls = 0;
    idp.setHandler('/openid-connect/token', (_b, res) => {
      calls++;
      setTimeout(() => json(res, 200, { access_token: 'at-shared', expires_in: 300 }), 30);
    });
    const tp = new TokenProvider({ ...profile(), clientSecret: 's' }, { env });
    const toks = await Promise.all([tp.getAccessToken(), tp.getAccessToken(), tp.getAccessToken()]);
    expect(toks).toEqual(['at-shared', 'at-shared', 'at-shared']);
    expect(calls).toBe(1);
  });
});
