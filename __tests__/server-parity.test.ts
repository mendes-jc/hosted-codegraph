// SPDX-License-Identifier: MIT
/**
 * The main guard for the self-hosted backend: an agent asking through cg-server
 * gets exactly what it would get from a local index of the same repo.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { ServerClient } from '../src/remote/server-client';
import type { TokenProvider } from '../src/remote/oidc-client';
import { hasAttachIdentity, AttachResolutionError, clearAttachCaches } from '../src/db/attach-resolver';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture, FIXTURE_FILES } from './helpers/server-fixture';

const REPO = 'acme/fixture';
const ENV_KEYS = ['SPANNERCG_SERVER_URL', 'SPANNERCG_OIDC_ISSUER', 'SPANNERCG_OIDC_CLIENT_ID', 'SPANNERCG_OIDC_CLIENT_SECRET', 'XDG_CONFIG_HOME', 'APPDATA'];

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;
let tmp: string;
let server: http.Server;
let url: string;
let local: CodeGraph;
let remote: CodeGraph;
const savedEnv: Record<string, string | undefined> = {};

function client(): ServerClient {
  const tokens = {
    getAccessToken: async () => idp.token({ realm_access: { roles: ['cg-publisher'] } }),
    invalidate: () => undefined,
  } as unknown as TokenProvider;
  return new ServerClient({ url, issuer: idp.issuer, clientId: 'spannercg-cli' }, tokens);
}

function text(r: { content?: Array<{ text?: string }> }): string {
  return r.content?.[0]?.text ?? '';
}

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-parity-'));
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
  await client().uploadSnapshot(REPO, fx.packed, null);

  local = await CodeGraph.open(fx.dir);
  remote = await CodeGraph.openAttachedToServer(client(), REPO, fx.dir);

  // Machine-level server profile for the openAttached/open routing cases (CI-style: client credentials).
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg');
  process.env.APPDATA = path.join(tmp, 'xdg');
  process.env.SPANNERCG_SERVER_URL = url;
  process.env.SPANNERCG_OIDC_ISSUER = idp.issuer;
  process.env.SPANNERCG_OIDC_CLIENT_ID = 'spannercg-ci';
  process.env.SPANNERCG_OIDC_CLIENT_SECRET = 'ci-secret';
  idp.setHandler('/openid-connect/token', (_body, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ access_token: idp.token({ realm_access: { roles: ['cg-reader'] } }), expires_in: 300 }));
  });
  clearAttachCaches();
});

afterAll(async () => {
  local?.close();
  remote?.close();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  clearAttachCaches();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await idp.close();
  fx.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function checkoutWithRepoId(repoId: string): string {
  const dir = fs.mkdtempSync(path.join(tmp, 'checkout-'));
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId }));
  return dir;
}

describe('local vs cg-server parity', () => {
  it('spannercg_explore text is identical for a flow question, a symbol name and a misspelled symbol', async () => {
    const lh = new ToolHandler(local);
    const rh = new ToolHandler(remote);
    for (const query of ['how does main compute its result', 'middle', 'midle']) {
      const want = text(await lh.execute('spannercg_explore', { query }));
      const got = text(await rh.execute('spannercg_explore', { query }));
      expect(want, query).toContain('middle'); // a real answer, not an empty-result message
      expect(got, query).toBe(want);
    }
  });

  it('getCallers, getCallees and getImpactRadius are deep-equal for the middle of the chain', async () => {
    const middle = (await local.searchNodes('middle', { limit: 5 })).find((r) => r.node.name === 'middle')!.node;
    const callers = await local.getCallers(middle.id);
    const callees = await local.getCallees(middle.id);
    const impact = await local.getImpactRadius(middle.id);
    expect(callers.map((c) => c.node.name)).toContain('main');
    expect(callees.map((c) => c.node.name)).toContain('helper');
    expect(impact.nodes.size).toBeGreaterThan(1);
    expect(await remote.getCallers(middle.id)).toEqual(callers);
    expect(await remote.getCallees(middle.id)).toEqual(callees);
    expect(await remote.getImpactRadius(middle.id)).toEqual(impact);
  });

  it('hasAttachIdentity is true for a committed repoId when a server is configured', () => {
    const dir = checkoutWithRepoId(REPO);
    const env = { XDG_CONFIG_HOME: path.join(tmp, 'empty-xdg'), APPDATA: path.join(tmp, 'empty-xdg'), SPANNERCG_SERVER_URL: url, SPANNERCG_OIDC_ISSUER: idp.issuer, SPANNERCG_OIDC_CLIENT_ID: 'x' };
    expect(hasAttachIdentity(dir, env)).toBe(true);
    expect(hasAttachIdentity(dir, { XDG_CONFIG_HOME: path.join(tmp, 'empty-xdg'), APPDATA: path.join(tmp, 'empty-xdg') })).toBe(false);
  });

  it('openAttached on an unpublished repo id → AttachResolutionError repo-not-registered', async () => {
    const err = await CodeGraph.openAttached(checkoutWithRepoId('acme/unpublished')).catch((e) => e);
    expect(err).toBeInstanceOf(AttachResolutionError);
    expect(err.reason).toBe('repo-not-registered');
  });

  it('openForQueries (the MCP/CLI read path) on a checkout with no local index attaches to the server', async () => {
    const cg = await CodeGraph.openForQueries(checkoutWithRepoId(REPO));
    try {
      expect((await cg.searchNodes('middle', { limit: 5 })).some((r) => r.node.name === 'middle')).toBe(true);
    } finally {
      cg.close();
    }
    const err = await CodeGraph.openForQueries(checkoutWithRepoId('acme/unpublished')).catch((e) => e);
    expect(err).toBeInstanceOf(AttachResolutionError);
    expect(err.reason).toBe('repo-not-registered');
  });

  it('with the checkout deleted, explore through the server still shows function bodies (file_contents)', async () => {
    local.close();
    for (const rel of Object.keys(FIXTURE_FILES)) fs.rmSync(path.join(fx.dir, rel), { force: true });
    const got = text(await new ToolHandler(remote).execute('spannercg_explore', { query: 'middle' }));
    expect(got).toContain('return helper() + 1');
  });
});
