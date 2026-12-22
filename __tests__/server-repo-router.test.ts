// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import { ToolHandler } from '../src/mcp/tools';
import { RepoRouter, configuredRepoRouter } from '../src/mcp/repo-router';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { ServerClient } from '../src/remote/server-client';
import { AuthRequiredError, type TokenProvider } from '../src/remote/oidc-client';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture, FIXTURE_FILES } from './helpers/server-fixture';

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;
let fx2: Awaited<ReturnType<typeof packedFixture>>;
let other: Awaited<ReturnType<typeof packedFixture>>;
let tmp: string;
let server: http.Server;
let url: string;
let c: ServerClient;

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
  fx2 = await packedFixture({ ...FIXTURE_FILES, 'd.ts': 'export function addedLater(): number { return 4; }\n' });
  other = await packedFixture({ 'z.ts': 'export function zeta(): number { return 26; }\n' });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-router-'));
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
  const tokens = {
    getAccessToken: async () => idp.token({ realm_access: { roles: ['cg-publisher'] } }),
    invalidate: () => undefined,
  } as unknown as TokenProvider;
  c = new ServerClient({ url, issuer: idp.issuer, clientId: 'spannercg-cli' }, tokens);
  await c.uploadSnapshot('acme/fixture', fx.packed, null);
  await c.uploadSnapshot('acme/other', other.packed, null);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await idp.close();
  fx.cleanup();
  fx2.cleanup();
  other.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('RepoRouter.forServer', () => {
  it('lists repos from the server and resolves a partial name', async () => {
    const router = RepoRouter.forServer(c);
    try {
      expect(router.instanceLabel).toBe(url);
      const repos = await router.listRepos();
      expect(repos.map((r) => r.repoId).sort()).toEqual(['acme/fixture', 'acme/other']);
      const res = await router.resolve('fixture');
      expect(res.ok && res.repo.repoId).toBe('acme/fixture');
    } finally {
      router.closeAll();
    }
  });

  it('open() via repo name answers explore', async () => {
    const router = RepoRouter.forServer(c);
    try {
      const res = await router.resolve('other');
      if (!res.ok) throw new Error('unresolved');
      const cg = await router.open(res.repo);
      const out = (await new ToolHandler(cg).execute('spannercg_explore', { query: 'zeta' })).content?.[0]?.text ?? '';
      expect(out).toContain('zeta');
    } finally {
      router.closeAll();
    }
  });

  it('republish changes updatedAt → router reopens and serves the new symbol (Review Focus 4)', async () => {
    const router = RepoRouter.forServer(c, { resolveFreshnessTtlMs: 0 });
    try {
      let res = await router.resolve('fixture');
      if (!res.ok) throw new Error('unresolved');
      const first = await router.open(res.repo);
      expect((await first.searchNodes('addedLater', { limit: 5 })).some((r) => r.node.name === 'addedLater')).toBe(false);

      const current = (await c.getRepo('acme/fixture'))!.currentVersion;
      await new Promise((r) => setTimeout(r, 5)); // distinct updatedAt
      await c.uploadSnapshot('acme/fixture', fx2.packed, current);

      res = await router.resolve('fixture');
      if (!res.ok) throw new Error('unresolved');
      const second = await router.open(res.repo);
      expect(second).not.toBe(first);
      expect((await second.searchNodes('addedLater', { limit: 5 })).some((r) => r.node.name === 'addedLater')).toBe(true);
    } finally {
      router.closeAll();
    }
  });

  it('configuredRepoRouter: a server profile wins; with nothing configured there is no router', () => {
    const xdg = fs.mkdtempSync(path.join(tmp, 'xdg-'));
    const base = { XDG_CONFIG_HOME: xdg, APPDATA: xdg };
    const viaServer = configuredRepoRouter({ ...base, SPANNERCG_SERVER_URL: url, SPANNERCG_OIDC_ISSUER: idp.issuer, SPANNERCG_OIDC_CLIENT_ID: 'cli' });
    expect(viaServer?.instanceLabel).toBe(url);
    viaServer?.closeAll();
    expect(configuredRepoRouter(base)).toBeNull();
  });

  it('a repo that resolves but cannot be opened for an attach reason (expired login) tells the agent why, not "try again shortly"', async () => {
    let calls = 0;
    const flaky = new ServerClient({ url, issuer: idp.issuer, clientId: 'spannercg-cli' }, {
      getAccessToken: async () => {
        if (calls++ === 0) return idp.token({ realm_access: { roles: ['cg-reader'] } }); // the list succeeds
        throw new AuthRequiredError(url, 'your session expired or was revoked');
      },
      invalidate: () => undefined,
    } as unknown as TokenProvider);
    const router = RepoRouter.forServer(flaky);
    const handler = new ToolHandler(null);
    handler.setRepoRouter(router);
    try {
      const out = (await handler.execute('spannercg_explore', { query: 'zeta', repo: 'other' })).content?.[0]?.text ?? '';
      expect(out).toContain('spannercg login');
      expect(out).not.toContain('Try again shortly');
    } finally {
      handler.closeAll();
    }
  });
});
