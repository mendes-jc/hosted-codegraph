// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as net from 'net';
import * as http from 'http';
import * as zlib from 'zlib';
import type { AddressInfo } from 'net';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { ServerClient, ServerError, ServerUnreachableError } from '../src/remote/server-client';
import { HttpStore } from '../src/remote/http-store';
import type { TokenProvider } from '../src/remote/oidc-client';
import { GRAPH_STORE_METHODS, type GraphStore } from '../src/db/driver';
import { createDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { SqliteStore } from '../src/db/sqlite-store';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture, FIXTURE_FILES } from './helpers/server-fixture';

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;
let tmp: string;
let server: http.Server;
let url: string;
let localQ: QueryBuilder;
let local: SqliteStore;
let closeLocal: () => void;

const REPO = 'acme/fx';

function stubTokens(roles: string[] = ['cg-admin']): TokenProvider {
  return { getAccessToken: async () => idp.token({ realm_access: { roles } }), invalidate: () => undefined } as unknown as TokenProvider;
}
function client(opts: { timeoutMs?: number; at?: string } = {}): ServerClient {
  return new ServerClient({ url: opts.at ?? url, issuer: idp.issuer, clientId: 'spannercg-cli' }, stubTokens(), { timeoutMs: opts.timeoutMs ?? 5000 });
}

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-httpstore-'));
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

  // Local reference: the very same snapshot bytes, opened the way local mode opens a graph.
  const dbPath = path.join(tmp, 'local.db');
  fs.writeFileSync(dbPath, zlib.gunzipSync(fs.readFileSync(fx.packed.gzPath)));
  const { db } = createDatabase(dbPath, { readOnly: true });
  localQ = new QueryBuilder(db);
  local = new SqliteStore(localQ);
  closeLocal = () => db.close();
});

afterAll(async () => {
  closeLocal?.();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await idp.close();
  fx.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('HttpStore', () => {
  it('every GRAPH_STORE_METHODS call through HttpStore equals the local SqliteStore result', async () => {
    const store = new HttpStore(client(), REPO);
    const middle = (await local.getNodesByName('middle'))[0]!;
    const helper = (await local.getNodesByName('helper'))[0]!;
    const main = (await local.getNodesByName('main'))[0]!;
    const calls: Array<[keyof GraphStore, unknown[]]> = [
      ['getNodeById', [middle.id]],
      ['getNodesByIds', [[middle.id, helper.id, 'nope']]],
      ['getNodesByFile', ['b.ts']],
      ['getNodesByKind', ['function']],
      ['getNodesByName', ['middle']],
      ['getNodesByNamePrefix', ['m', 10]],
      ['getNodesByLowerName', ['middle']],
      ['getNodesByQualifiedNameExact', [middle.qualifiedName]],
      ['getOutgoingEdges', [middle.id]],
      ['getIncomingEdges', [middle.id]],
      ['getEdgesForNodes', [[middle.id, helper.id], 'both']],
      ['findEdgesBetweenNodes', [[middle.id, helper.id, main.id]]],
      ['searchNodes', ['mid', { limit: 10 }]],
      ['findNodesByExactName', [['middle', 'main'], {}]],
      ['findNodesByNameSubstring', ['ai', { limit: 10 }]],
      ['getFileByPath', ['b.ts']],
      ['getAllFiles', []],
      ['getAllFilePaths', []],
      ['getDependentFilePaths', ['a.ts']],
      ['getDependencyFilePaths', ['c.ts']],
      ['getNodeNamesByFiles', [['a.ts', 'b.ts']]],
      ['getStats', []],
      ['getNodeAndEdgeCount', []],
      ['getUnresolvedReferencesCount', []],
      ['getLastIndexedAt', []],
      ['getDominantFile', []],
      ['getTopRouteFile', []],
      ['getRoutingManifest', [10]],
      ['getMetadata', ['indexed_with_version']],
      ['getSegmentNameCounts', [['middle', 'main']]],
      ['getSegmentCoOccurrence', [[{ segment: 'mid', word: 'mid' }], 1, 10]],
      ['getNamesForSegment', ['middle', 10]],
      ['getDistinctNodeNames', [100, 0]],
    ];
    // Optional positional args passed as undefined (callers do this) must reach the server as undefined.
    const optionalArgCalls: Array<[keyof GraphStore, unknown[]]> = [
      ['getOutgoingEdges', [middle.id, undefined, undefined]],
      ['searchNodes', ['mid', undefined]],
      ['getEdgesForNodes', [[middle.id], 'outgoing', undefined]],
    ];
    // The table must cover every read method (setMetadata is the one write).
    expect(new Set(calls.map(([m]) => m))).toEqual(new Set(GRAPH_STORE_METHODS.filter((m) => m !== 'setMetadata')));
    for (const [m, args] of calls) {
      const want = await (local[m] as (...a: unknown[]) => Promise<unknown>)(...args);
      const got = await (store[m] as (...a: unknown[]) => Promise<unknown>)(...args);
      if (m === 'getStats') {
        // lastUpdated is Date.now() at call time on every backend, not data.
        expect({ ...(got as object), lastUpdated: 0 }, m).toEqual({ ...(want as object), lastUpdated: 0 });
        continue;
      }
      expect(got, m).toEqual(want);
    }
    for (const [m, args] of optionalArgCalls) {
      const want = await (local[m] as (...a: unknown[]) => Promise<unknown>)(...args);
      const got = await (store[m] as (...a: unknown[]) => Promise<unknown>)(...args);
      expect(got, `${m} with undefined args`).toEqual(want);
    }
    await expect(store.setMetadata('k', 'v')).rejects.toThrow(/read-only/);
  });

  it('getFileContents returns stored bodies', async () => {
    const store = new HttpStore(client(), REPO);
    const got = await store.getFileContents(['a.ts', 'missing.ts']);
    expect(got).toBeInstanceOf(Map);
    expect(got.get('a.ts')).toBe(FIXTURE_FILES['a.ts']);
    expect(got.has('missing.ts')).toBe(false);
  });

  it('projectNameTokens are sent and change searchNodes ranking identically to local', async () => {
    const store = new HttpStore(client(), REPO);
    const tokens = new Set(['middle']);
    store.setProjectNameTokens(tokens);
    expect(store.getProjectNameTokens()).toEqual(tokens);
    localQ.setProjectNameTokens(tokens);
    try {
      expect(await store.searchNodes('middle main', { limit: 10 })).toEqual(await local.searchNodes('middle main', { limit: 10 }));
    } finally {
      localQ.setProjectNameTokens(new Set());
    }
  });

  it('404 → ServerError repo_not_found', async () => {
    const err = await client().query('nope/x', 'getStats', []).catch((e) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect(err.code).toBe('repo_not_found');
    expect(err.status).toBe(404);
  });

  it('listRepos maps server rows onto registry rows', async () => {
    const rows = await client().listRepos();
    const row = rows.find((r) => r.repo_id === REPO)!;
    expect(row).toMatchObject({
      repo_id: REPO,
      graph_database: REPO,
      head_sha: fx.packed.headSha,
      artifact_policy: 'optional',
      writer_epoch: 0,
      active_job_id: null,
      git_remote: null,
      default_branch: null,
    });
    expect(typeof row.updated_at).toBe('string');
  });

  it('hung server → ServerUnreachableError within timeoutMs*2+slack, one retry (Review Focus 2)', async () => {
    // Count requests, not TCP connections: undici opens a spare socket after an abort.
    let requests = 0;
    const sockets: net.Socket[] = [];
    const hung = net.createServer((s) => {
      sockets.push(s);
      s.on('data', (d) => {
        if (/^POST \/v1\/repos\//.test(d.toString())) requests++;
      });
    });
    await new Promise<void>((r) => hung.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;
    try {
      const t0 = Date.now();
      const err = await client({ at, timeoutMs: 200 }).query(REPO, 'getStats', []).catch((e) => e);
      const elapsed = Date.now() - t0;
      expect(err).toBeInstanceOf(ServerUnreachableError);
      expect(err.message).toContain(at);
      expect(err.message).toContain('200');
      expect(elapsed).toBeLessThan(200 * 2 + 700);
      expect(requests).toBe(2);
    } finally {
      for (const s of sockets) s.destroy();
      hung.close();
    }
  });

  it('a server that stalls the body after sending headers → one retry, then ServerUnreachableError (Review Focus 2)', async () => {
    let requests = 0;
    const stalling = http.createServer((req, res) => {
      requests++;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"result":'); // ...and never finishes
    });
    await new Promise<void>((r) => stalling.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(stalling.address() as AddressInfo).port}`;
    try {
      const err = await client({ at, timeoutMs: 200 }).query(REPO, 'getStats', []).catch((e) => e);
      expect(err).toBeInstanceOf(ServerUnreachableError);
      expect(err.message).toContain(at);
      expect(err.message).toContain('200');
      expect(requests).toBe(2);
    } finally {
      stalling.closeAllConnections();
      stalling.close();
    }
  });

  it('non-JSON error bodies (e.g. from a proxy) map the status to the API error codes', async () => {
    const proxy = http.createServer((req, res) => {
      req.resume();
      const status = req.url!.includes('forbidden') ? 403 : req.url!.includes('missing') ? 404 : 401;
      res.writeHead(status, { 'content-type': 'text/html' });
      res.end('<html>nope</html>');
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      const c = client({ at });
      expect((await c.query('acme/unauth', 'getStats', []).catch((e) => e)).code).toBe('unauthorized');
      expect((await c.query('acme/forbidden', 'getStats', []).catch((e) => e)).code).toBe('forbidden');
      expect((await c.query('acme/missing', 'getStats', []).catch((e) => e)).code).toBe('repo_not_found');
      expect(await c.getRepo('acme/missing')).toBeNull();
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  });

  it('PUT is not retried on 500', async () => {
    let puts = 0;
    const failing = http.createServer((req, res) => {
      if (req.method === 'PUT') puts++;
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'internal', message: 'internal server error' } }));
      });
    });
    await new Promise<void>((r) => failing.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(failing.address() as AddressInfo).port}`;
    try {
      const err = await client({ at }).uploadSnapshot(REPO, fx.packed, null).catch((e) => e);
      expect(err).toBeInstanceOf(ServerError);
      expect(err.status).toBe(500);
      expect(puts).toBe(1);
    } finally {
      failing.closeAllConnections();
      failing.close();
    }
  });
});
