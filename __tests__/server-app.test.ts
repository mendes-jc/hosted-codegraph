// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as zlib from 'zlib';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { encodeWire, decodeWire } from '../src/remote/wire';
import { createDatabase } from '../src/db/sqlite-adapter';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture, FIXTURE_FILES } from './helpers/server-fixture';

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;
let fx2: Awaited<ReturnType<typeof packedFixture>>;

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
  fx2 = await packedFixture({ ...FIXTURE_FILES, 'd.ts': 'export function added(): number { return 4; }\n' });
});
afterAll(async () => {
  await idp.close();
  fx.cleanup();
  fx2.cleanup();
});

let parent: string;
let snapDir: string;
let server: http.Server;
let base: string;
let logs: Array<Record<string, unknown>>;
let registry: MemoryServerRegistry;

const reader = () => idp.token({ realm_access: { roles: ['cg-reader'] } });
const publisher = () => idp.token({ realm_access: { roles: ['cg-publisher'] } });
const admin = () => idp.token({ realm_access: { roles: ['cg-admin'] } });

beforeEach(async () => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-app-'));
  snapDir = path.join(parent, 'snapshots');
  logs = [];
  registry = new MemoryServerRegistry();
  const snapshots = new LocalDiskSnapshotStore(snapDir);
  server = createApp({
    registry,
    snapshots,
    pool: new RepoPool(snapshots, 4, 0),
    verifier: new JwtVerifier({ issuer: idp.issuer, audience: TEST_AUDIENCE }),
    policy: roleBasedPolicy,
    maxSnapshotBytes: 8 * 1024 * 1024,
    metricsPublic: false,
    log: (rec) => logs.push(rec),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections(); // don't wait out the client's keep-alive in teardown
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(parent, { recursive: true, force: true });
});

const enc = encodeURIComponent;

async function publish(
  repo: string,
  gzPath: string,
  precondition: Record<string, string>,
  token = publisher()
): Promise<Response> {
  return fetch(`${base}/v1/repos/${enc(repo)}/snapshot`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/gzip',
      'x-cg-head-sha': 'b'.repeat(40),
      'x-cg-languages': 'typescript,javascript',
      'x-cg-extractor-version': '0.1.19',
      ...precondition,
    },
    body: fs.readFileSync(gzPath),
  });
}

async function query(repo: string, method: string, args: unknown[], token = reader()): Promise<Response> {
  return fetch(`${base}/v1/repos/${enc(repo)}/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: encodeWire({ method, args }),
  });
}

async function errCode(res: Response): Promise<string> {
  const body = (await res.json()) as { error: { code: string; message: string } };
  return body.error.code;
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

describe('cg-server HTTP API', () => {
  it('publish → list → query getNodesByName → fetch snapshot ETag/304', async () => {
    const put = await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    expect(put.status).toBe(201);
    const { version } = (await put.json()) as { version: string };
    expect(version).toMatch(/^[0-9a-f-]{36}$/);

    const list = await fetch(`${base}/v1/repos`, { headers: { authorization: `Bearer ${reader()}` } });
    expect(list.status).toBe(200);
    const { repos } = (await list.json()) as { repos: Array<Record<string, unknown>> };
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ repoId: 'acme/fx', currentVersion: version, languages: ['typescript', 'javascript'], headSha: 'b'.repeat(40) });

    const one = await fetch(`${base}/v1/repos/${enc('acme/fx')}`, { headers: { authorization: `Bearer ${reader()}` } });
    expect(one.status).toBe(200);

    const q = await query('acme/fx', 'getNodesByName', ['middle']);
    expect(q.status).toBe(200);
    const { result } = decodeWire<{ result: Array<{ name: string }> }>(await q.text());
    expect(result.map((n) => n.name)).toEqual(['middle']);

    const fc = await query('acme/fx', 'getFileContents', [['a.ts']]);
    expect(decodeWire<{ result: Map<string, string> }>(await fc.text()).result.get('a.ts')).toBe(FIXTURE_FILES['a.ts']);

    const snap = await fetch(`${base}/v1/repos/${enc('acme/fx')}/snapshot`, { headers: { authorization: `Bearer ${publisher()}` } });
    expect(snap.status).toBe(200);
    expect(snap.headers.get('etag')).toBe(`"${version}"`);
    const bytes = Buffer.from(await snap.arrayBuffer());
    expect(bytes.equals(fs.readFileSync(fx.packed.gzPath))).toBe(true);

    const cached = await fetch(`${base}/v1/repos/${enc('acme/fx')}/snapshot`, {
      headers: { authorization: `Bearer ${publisher()}`, 'if-none-match': `"${version}"` },
    });
    expect(cached.status).toBe(304);
  });

  it('missing token 401; reader cannot PUT 403; publisher cannot DELETE 403; reader cannot GET snapshot 403', async () => {
    expect((await fetch(`${base}/v1/repos`)).status).toBe(401);
    const bad = await fetch(`${base}/v1/repos`, { headers: { authorization: 'Bearer nope' } });
    expect(bad.status).toBe(401);
    expect(await errCode(bad)).toBe('unauthorized');
    const r = await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' }, reader());
    expect(r.status).toBe(403);
    expect(await errCode(r)).toBe('forbidden');
    await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    const d = await fetch(`${base}/v1/repos/${enc('acme/fx')}`, { method: 'DELETE', headers: { authorization: `Bearer ${publisher()}` } });
    expect(d.status).toBe(403);
    const g = await fetch(`${base}/v1/repos/${enc('acme/fx')}/snapshot`, { headers: { authorization: `Bearer ${reader()}` } });
    expect(g.status).toBe(403);
  });

  it('PUT without If-Match or If-None-Match → 400', async () => {
    const r = await publish('acme/fx', fx.packed.gzPath, {});
    expect(r.status).toBe(400);
    expect(await errCode(r)).toBe('bad_request');
  });

  it('stale If-Match → 409 and no orphan file', async () => {
    const first = (await (await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' })).json()) as { version: string };
    const before = filesUnder(snapDir).filter((f) => f.endsWith('.gz'));
    const stale = await publish('acme/fx', fx2.packed.gzPath, { 'if-match': '"0f8e1c2a-1111-4222-8333-444455556666"' });
    expect(stale.status).toBe(409);
    expect(await errCode(stale)).toBe('version_conflict');
    const again = await publish('acme/fx', fx2.packed.gzPath, { 'if-none-match': '*' });
    expect(again.status).toBe(409);
    expect(filesUnder(snapDir).filter((f) => f.endsWith('.gz'))).toEqual(before);
    expect((await registry.getRepo('acme/fx'))!.currentVersion).toBe(first.version);
  });

  it('snapshot with schema skew → 422 snapshot_invalid, and nothing kept', async () => {
    const tmp = path.join(parent, 'skew.db');
    fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(fx.packed.gzPath)));
    const { db } = createDatabase(tmp);
    db.exec('DELETE FROM schema_versions');
    db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (9, 0, ?)').run('old');
    db.close();
    fs.writeFileSync(tmp + '.gz', zlib.gzipSync(fs.readFileSync(tmp)));
    const r = await publish('acme/fx', tmp + '.gz', { 'if-none-match': '*' });
    expect(r.status).toBe(422);
    expect(await errCode(r)).toBe('snapshot_invalid');
    expect(filesUnder(snapDir)).toEqual([]);
    expect(await registry.getRepo('acme/fx')).toBeNull();
  });

  it('upload over maxSnapshotBytes → 413 (Review Focus 5)', async () => {
    const big = path.join(parent, 'big.gz');
    fs.writeFileSync(big, require('crypto').randomBytes(9 * 1024 * 1024));
    const r = await publish('acme/fx', big, { 'if-none-match': '*' });
    expect(r.status).toBe(413);
    expect(await errCode(r)).toBe('payload_too_large');
    expect(filesUnder(snapDir)).toEqual([]);
  });

  it('repo ids ../x, %2e%2e, a%2F%2Fb, bad escapes → 400; no file created outside snapshot dir (Review Focus 5)', async () => {
    // Raw http.request: fetch/URL would normalize dot segments before they reach the server.
    const { request } = await import('http');
    const rawPut = (rawPath: string) =>
      new Promise<number>((resolve, reject) => {
        const u = new URL(base);
        const req = request(
          { host: u.hostname, port: u.port, method: 'PUT', path: rawPath, headers: { authorization: `Bearer ${publisher()}`, 'if-none-match': '*' } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on('error', reject);
        req.end(fs.readFileSync(fx.packed.gzPath));
      });
    for (const raw of ['..%2Fx', '%2e%2e', '..', 'a%2F%2Fb', '%E0%A4%A', 'a%2F..%2Fb', '.', '%2F']) {
      expect(await rawPut(`/v1/repos/${raw}/snapshot`), raw).toBe(400);
    }
    const outside = fs.readdirSync(parent).filter((n) => n !== 'snapshots');
    expect(outside).toEqual([]);
    expect(filesUnder(snapDir)).toEqual([]);
  });

  it('query: setMetadata → 400 method_not_allowed; unknown repo → 404; malformed body → 400', async () => {
    await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    const r = await query('acme/fx', 'setMetadata', ['k', 'v']);
    expect(r.status).toBe(400);
    expect(await errCode(r)).toBe('method_not_allowed');
    const missing = await query('acme/none', 'getNodesByName', ['x']);
    expect(missing.status).toBe(404);
    expect(await errCode(missing)).toBe('repo_not_found');
    const bad = await fetch(`${base}/v1/repos/${enc('acme/fx')}/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${reader()}` },
      body: '{not json',
    });
    expect(bad.status).toBe(400);
  });

  it('query: a negative limit is clamped instead of meaning "unlimited"', async () => {
    await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    const all = decodeWire<{ result: string[] }>(await (await query('acme/fx', 'getDistinctNodeNames', [100, 0])).text()).result;
    expect(all.length).toBeGreaterThan(0);
    const neg = decodeWire<{ result: string[] }>(await (await query('acme/fx', 'getDistinctNodeNames', [-1, 0])).text()).result;
    expect(neg).toEqual([]);
  });

  it('query body over 1 MiB → 413', async () => {
    await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    const r = await query('acme/fx', 'getNodesByName', ['x'.repeat(2 * 1024 * 1024)]);
    expect(r.status).toBe(413);
  });

  it('third publish deletes the oldest version', async () => {
    const v1 = ((await (await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' })).json()) as { version: string }).version;
    const v2 = ((await (await publish('acme/fx', fx2.packed.gzPath, { 'if-match': `"${v1}"` })).json()) as { version: string }).version;
    const r3 = await publish('acme/fx', fx.packed.gzPath, { 'if-match': `"${v2}"` });
    expect(r3.status).toBe(201);
    const v3 = ((await r3.json()) as { version: string }).version;
    expect(await registry.listVersions('acme/fx')).toEqual([v3, v2]);
    const gz = filesUnder(snapDir).filter((f) => f.endsWith('.db.gz')).map((f) => path.basename(f, '.db.gz')).sort();
    expect(gz).toEqual([v2, v3].sort());
  });

  it('a republish is served on the next query (Review Focus 4)', async () => {
    const v1 = ((await (await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' })).json()) as { version: string }).version;
    expect(decodeWire<{ result: unknown[] }>(await (await query('acme/fx', 'getNodesByName', ['added'])).text()).result).toEqual([]);
    await publish('acme/fx', fx2.packed.gzPath, { 'if-match': `"${v1}"` });
    expect(decodeWire<{ result: unknown[] }>(await (await query('acme/fx', 'getNodesByName', ['added'])).text()).result).toHaveLength(1);
  });

  it('DELETE (admin) drops the repo and its snapshots', async () => {
    await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    await query('acme/fx', 'getNodesByName', ['main']);
    const d = await fetch(`${base}/v1/repos/${enc('acme/fx')}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin()}` } });
    expect(d.status).toBe(204);
    expect(await registry.getRepo('acme/fx')).toBeNull();
    expect(filesUnder(snapDir)).toEqual([]);
    expect((await query('acme/fx', 'getNodesByName', ['main'])).status).toBe(404);
  });

  it('healthz is public; metrics needs admin and reports counters', async () => {
    const h = await fetch(`${base}/healthz`);
    expect(h.status).toBe(200);
    expect(await h.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${reader()}` } })).status).toBe(403);
    await publish('acme/fx', fx.packed.gzPath, { 'if-none-match': '*' });
    await query('acme/fx', 'getNodesByName', ['main']);
    const m = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${admin()}` } });
    expect(m.status).toBe(200);
    const text = await m.text();
    expect(text).toMatch(/cg_requests_total\{route="query",status="200"\} 1/);
    expect(text).toMatch(/cg_publishes_total\{result="ok"\} 1/);
    expect(text).toMatch(/cg_query_seconds_count 1/);
    expect(text).toMatch(/cg_pool_open 1/);
  });

  it('unknown route → 404', async () => {
    const r = await fetch(`${base}/v2/whatever`, { headers: { authorization: `Bearer ${reader()}` } });
    expect(r.status).toBe(404);
  });

  it('log lines never contain "Bearer" or the token', async () => {
    const tok = reader();
    await fetch(`${base}/v1/repos`, { headers: { authorization: `Bearer ${tok}` } });
    await fetch(`${base}/v1/repos`, { headers: { authorization: 'Bearer garbage' } });
    expect(logs.length).toBeGreaterThanOrEqual(2);
    const all = JSON.stringify(logs);
    expect(all).not.toContain('Bearer');
    expect(all).not.toContain(tok.split('.')[1]!);
    expect(logs[0]).toMatchObject({ method: 'GET', route: 'list', status: 200, sub: 'user-1' });
    expect(typeof logs[0]!.ms).toBe('number');
  });
});
