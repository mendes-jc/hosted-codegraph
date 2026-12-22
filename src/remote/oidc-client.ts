// SPDX-License-Identifier: MIT
/**
 * Keycloak (OIDC) tokens for the spannercg CLI / MCP server.
 *  - Engineers: device authorization grant (`spannercg login`); the refresh
 *    token is stored in <config dir>/credentials.json (0600), keyed by
 *    "<issuer> <clientId>", and rotated on every refresh.
 *  - CI: client-credentials grant from env; nothing is written to disk.
 * Access tokens live only in memory.
 */

import * as fs from 'fs';
import * as path from 'path';
import { globalConfigDir } from '../setup/global-config';
import type { ServerProfile } from './server-profile';

const HTTP_TIMEOUT_MS = 10_000;
/** Refresh this long before the access token expires. */
const EXPIRY_MARGIN_MS = 30_000;

export class AuthRequiredError extends Error {
  constructor(url: string, detail?: string) {
    super(`Not logged in to ${url} — run \`spannercg login\`${detail ? ` (${detail})` : ''}`);
    this.name = 'AuthRequiredError';
  }
}

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(globalConfigDir(env), 'credentials.json');
}

function credKey(p: ServerProfile): string {
  return `${p.issuer} ${p.clientId}`;
}

function readCreds(env: NodeJS.ProcessEnv): Record<string, { refresh_token?: string }> {
  try {
    const v = JSON.parse(fs.readFileSync(credentialsPath(env), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeCreds(env: NodeJS.ProcessEnv, creds: Record<string, unknown>): void {
  const p = credentialsPath(env);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function storedRefreshToken(env: NodeJS.ProcessEnv, p: ServerProfile): string | undefined {
  return readCreds(env)[credKey(p)]?.refresh_token;
}

function storeRefreshToken(env: NodeJS.ProcessEnv, p: ServerProfile, rt: string): void {
  const creds = readCreds(env);
  creds[credKey(p)] = { refresh_token: rt };
  writeCreds(env, creds);
}

/** Remove the stored refresh token only if it is still `expected` (another process may have replaced it). */
function forgetRefreshToken(env: NodeJS.ProcessEnv, p: ServerProfile, expected: string): void {
  const creds = readCreds(env);
  if (creds[credKey(p)]?.refresh_token !== expected) return;
  delete creds[credKey(p)];
  writeCreds(env, creds);
}

interface Endpoints {
  token: string;
  device?: string;
}

async function discover(p: ServerProfile, fetchImpl: typeof fetch): Promise<Endpoints> {
  const res = await fetchImpl(`${p.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`cannot reach the identity provider at ${p.issuer} (HTTP ${res.status})`);
  const d = (await res.json()) as Record<string, unknown>;
  if (typeof d.token_endpoint !== 'string') throw new Error(`identity provider at ${p.issuer} has no token endpoint`);
  return {
    token: d.token_endpoint,
    device: typeof d.device_authorization_endpoint === 'string' ? d.device_authorization_endpoint : undefined,
  };
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function postForm(url: string, form: Record<string, string>, fetchImpl: typeof fetch): Promise<{ status: number; body: TokenResponse }> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  let body: TokenResponse = {};
  try {
    body = (await res.json()) as TokenResponse;
  } catch {
    /* non-JSON error body */
  }
  return { status: res.status, body };
}

export class TokenProvider {
  private cached: { token: string; expiresAt: number } | null = null;
  private inFlight: Promise<string> | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly raceGraceMs: number;

  /**
   * @param opts.raceGraceMs after a rejected refresh token, how long to wait for another
   *   process (CLI vs MCP server) that may be rotating the same token to store its successor.
   */
  constructor(
    private readonly p: ServerProfile,
    opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; raceGraceMs?: number } = {}
  ) {
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.raceGraceMs = opts.raceGraceMs ?? 1000;
  }

  async getAccessToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return this.cached.token;
    if (!this.inFlight) {
      this.inFlight = this.fetchToken().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  /** Drop the cached access token (e.g. after the server answered 401). */
  invalidate(): void {
    this.cached = null;
  }

  private async fetchToken(): Promise<string> {
    const ep = await discover(this.p, this.fetchImpl);
    let body: TokenResponse;
    if (this.p.clientSecret) {
      body = await this.grant(ep, { grant_type: 'client_credentials', client_id: this.p.clientId, client_secret: this.p.clientSecret });
    } else {
      body = await this.refresh(ep);
    }
    if (!this.p.clientSecret && body.refresh_token) storeRefreshToken(this.env, this.p, body.refresh_token);
    const ttl = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 60;
    const token = body.access_token!; // grant() only returns bodies with an access token
    this.cached = { token, expiresAt: Date.now() + ttl * 1000 };
    return token;
  }

  /** One token request; throws on any non-success. */
  private async grant(ep: Endpoints, form: Record<string, string>): Promise<TokenResponse> {
    const { status, body } = await postForm(ep.token, form, this.fetchImpl);
    if (status === 200 && body.access_token) return body;
    if (body.error === 'invalid_client' || body.error === 'unauthorized_client') {
      throw new Error(
        `the identity provider at ${this.p.issuer} rejected client "${this.p.clientId}" (${body.error}) — ` +
          `check the client id/secret and that the client is allowed this grant`
      );
    }
    throw Object.assign(new Error(`token request to ${this.p.issuer} failed: ${body.error ?? `HTTP ${status}`}`), {
      oauthError: body.error,
    });
  }

  /**
   * Refresh with the stored token. A rotating refresh token can be spent by another
   * process (CLI and MCP server share credentials.json) between our read and our
   * request: on invalid_grant, wait for that process to store the successor and
   * retry with it once; only a token nobody replaced is removed.
   */
  private async refresh(ep: Endpoints): Promise<TokenResponse> {
    let sent = storedRefreshToken(this.env, this.p);
    if (!sent) throw new AuthRequiredError(this.p.url);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.grant(ep, { grant_type: 'refresh_token', client_id: this.p.clientId, refresh_token: sent });
      } catch (err) {
        if ((err as { oauthError?: string }).oauthError !== 'invalid_grant') throw err;
        let now = storedRefreshToken(this.env, this.p);
        if (now === sent && attempt === 0) {
          await new Promise((r) => setTimeout(r, this.raceGraceMs));
          now = storedRefreshToken(this.env, this.p);
        }
        if (now && now !== sent && attempt === 0) {
          sent = now;
          continue;
        }
        forgetRefreshToken(this.env, this.p, sent);
        throw new AuthRequiredError(this.p.url, 'your session expired or was revoked');
      }
    }
  }
}

/**
 * Device authorization grant (RFC 8628). Calls `prompt` once with the URL to
 * open and the code to confirm, polls until the user approves, and stores the
 * refresh token.
 */
export async function deviceLogin(
  p: ServerProfile,
  prompt: (verificationUri: string, userCode: string) => void,
  opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; minIntervalMs?: number; slowDownMs?: number } = {}
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const ep = await discover(p, fetchImpl);
  if (!ep.device) {
    throw new Error(`the identity provider does not offer device login — enable "OAuth 2.0 Device Authorization Grant" on client "${p.clientId}"`);
  }
  const start = await postForm(ep.device, { client_id: p.clientId, scope: 'openid' }, fetchImpl);
  const d = start.body as TokenResponse & {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
  };
  if (start.status !== 200 || !d.device_code || !d.user_code) {
    throw new Error(`device login could not start: ${d.error_description ?? d.error ?? `HTTP ${start.status}`}`);
  }
  prompt(d.verification_uri_complete ?? d.verification_uri ?? ep.device, d.user_code);

  let intervalMs = Math.max(opts.minIntervalMs ?? 1000, (d.interval ?? 5) * 1000);
  const deadline = Date.now() + (d.expires_in ?? 600) * 1000;
  for (;;) {
    if (Date.now() > deadline) throw new Error('device login timed out — run `spannercg login` again');
    await new Promise((r) => setTimeout(r, intervalMs));
    const { status, body } = await postForm(
      ep.token,
      { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: d.device_code, client_id: p.clientId },
      fetchImpl
    );
    if (status === 200 && body.access_token) {
      if (!body.refresh_token) throw new Error('the identity provider returned no refresh token');
      storeRefreshToken(env, p, body.refresh_token);
      return;
    }
    switch (body.error) {
      case 'authorization_pending':
        continue;
      case 'slow_down':
        intervalMs += opts.slowDownMs ?? 5000;
        continue;
      case 'access_denied':
        throw new Error('login was denied');
      case 'expired_token':
        throw new Error('device code expired — run `spannercg login` again');
      default:
        throw new Error(`device login failed: ${body.error_description ?? body.error ?? `HTTP ${status}`}`);
    }
  }
}
