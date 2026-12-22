// SPDX-License-Identifier: MIT
/** What an engineer's agent is told when attaching to cg-server fails. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import CodeGraph from '../src/index';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { ServerClient } from '../src/remote/server-client';
import { AuthRequiredError, type TokenProvider } from '../src/remote/oidc-client';
import { AttachResolutionError, clearAttachCaches } from '../src/db/attach-resolver';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture } from './helpers/server-fixture';

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;
let tmp: string;
let server: http.Server;
let url: string;

function clientWith(tokens: Partial<TokenProvider>): ServerClient {
  return new ServerClient({ url, issuer: idp.issuer, clientId: 'spannercg-cli' }, { invalidate: () => undefined, ...tokens } as TokenProvider);
}

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-err-'));
  const snapshots = new LocalDiskSnapshotStore(path.join(tmp, 'snapshots'));
  server = createApp({
    registry: new MemoryServerRegistry(),
    snapshots,
    pool: new RepoPool(snapshots, 4, 0),
    verifier: new JwtVerifier({ issuer: idp.issuer, audience: TEST_AUDIENCE }),
    policy: roleBasedPolicy,
    maxSnapshotBytes: 64 * 1024 * 1024,
    metricsPublic: false,
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await clientWith({ getAccessToken: async () => idp.token({ realm_access: { roles: ['cg-publisher'] } }) }).uploadSnapshot('acme/fixture', fx.packed, null);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await idp.close();
  fx.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('attach-to-server errors reach the agent as AttachResolutionError', () => {
  it('not logged in → reason auth-required, message says to run spannercg login', async () => {
    const c = clientWith({ getAccessToken: async () => { throw new AuthRequiredError(url); } });
    const err = await CodeGraph.openAttachedToServer(c, 'acme/fixture', tmp).catch((e) => e);
    expect(err).toBeInstanceOf(AttachResolutionError);
    expect(err.reason).toBe('auth-required');
    expect(err.message).toContain('spannercg login');
  });

  it('account without cg-reader → reason forbidden, message names the role', async () => {
    const c = clientWith({ getAccessToken: async () => idp.token({ realm_access: { roles: [] } }) });
    const err = await CodeGraph.openAttachedToServer(c, 'acme/fixture', tmp).catch((e) => e);
    expect(err).toBeInstanceOf(AttachResolutionError);
    expect(err.reason).toBe('forbidden');
    expect(err.message).toContain('cg-reader');
  });

  it('half-configured server env with no Spanner setup → reason server-misconfigured naming the missing variables', async () => {
    const keys = ['SPANNERCG_SERVER_URL', 'SPANNERCG_OIDC_ISSUER', 'SPANNERCG_OIDC_CLIENT_ID', 'XDG_CONFIG_HOME', 'APPDATA'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const dir = fs.mkdtempSync(path.join(tmp, 'checkout-'));
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/fixture' }));
    try {
      process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg-empty');
      process.env.APPDATA = path.join(tmp, 'xdg-empty');
      process.env.SPANNERCG_SERVER_URL = url;
      delete process.env.SPANNERCG_OIDC_ISSUER;
      delete process.env.SPANNERCG_OIDC_CLIENT_ID;
      clearAttachCaches();
      const err = await CodeGraph.openForQueries(dir).catch((e) => e);
      expect(err).toBeInstanceOf(AttachResolutionError);
      expect(err.reason).toBe('server-misconfigured');
      expect(err.message).toContain('SPANNERCG_OIDC_ISSUER');
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      clearAttachCaches();
    }
  });
});
