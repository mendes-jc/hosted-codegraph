// SPDX-License-Identifier: MIT
/** Failure-path behaviour of the cg-server HTTP API: aborts, oversized bodies, registry failures, timeouts. */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as net from 'net';
import { PassThrough } from 'stream';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import { createApp, type AppDeps } from '../src/server/app';
import { MemoryServerRegistry, type ServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore, type SnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { validateSnapshotOffThread, SnapshotInvalidError } from '../src/server/validate-snapshot';
import { createDatabase } from '../src/db/sqlite-adapter';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture } from './helpers/server-fixture';

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
});
afterAll(async () => {
  await idp.close();
  fx.cleanup();
});

const publisher = () => idp.token({ realm_access: { roles: ['cg-publisher'] } });
const reader = () => idp.token({ realm_access: { roles: ['cg-reader'] } });

interface Running {
  server: http.Server;
  base: string;
  port: number;
  snapDir: string;
  logs: Array<Record<string, unknown>>;
  registry: ServerRegistry;
}
const running: Running[] = [];
const parents: string[] = [];

async function start(over: Partial<AppDeps> & { wrapRegistry?: (r: MemoryServerRegistry) => ServerRegistry; wrapSnapshots?: (s: SnapshotStore) => SnapshotStore } = {}): Promise<Running> {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-robust-'));
  parents.push(parent);
  const snapDir = path.join(parent, 'snapshots');
  const logs: Array<Record<string, unknown>> = [];
  const disk = new LocalDiskSnapshotStore(snapDir);
  const snapshots = over.wrapSnapshots ? over.wrapSnapshots(disk) : disk;
  const registry = over.wrapRegistry ? over.wrapRegistry(new MemoryServerRegistry()) : new MemoryServerRegistry();
  const server = createApp({
    registry,
    snapshots,
    pool: new RepoPool(snapshots, 4, 0),
    verifier: new JwtVerifier({ issuer: idp.issuer, audience: TEST_AUDIENCE }),
    policy: roleBasedPolicy,
    maxSnapshotBytes: 8 * 1024 * 1024,
    metricsPublic: false,
    log: (rec) => logs.push(rec),
    ...over,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const r: Running = { server, base: `http://127.0.0.1:${port}`, port, snapDir, logs, registry };
  running.push(r);
  return r;
}

afterEach(async () => {
  for (const r of running.splice(0)) {
    r.server.closeAllConnections();
    await new Promise<void>((res) => r.server.close(() => res()));
  }
  for (const p of parents.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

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

async function waitFor(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

function publish(r: Running, repo: string, precondition: Record<string, string> = { 'if-none-match': '*' }): Promise<Response> {
  return fetch(`${r.base}/v1/repos/${encodeURIComponent(repo)}/snapshot`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${publisher()}`, ...precondition },
    body: fs.readFileSync(fx.packed.gzPath),
  });
}

describe('cg-server failure paths', () => {
  it('client abort mid-upload: the handler settles, the partial upload is removed, and the request is logged', async () => {
    const r = await start();
    const sock = net.connect(r.port, '127.0.0.1');
    await new Promise<void>((res) => sock.once('connect', () => res()));
    sock.write(
      `PUT /v1/repos/acme%2Fx/snapshot HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${publisher()}\r\n` +
        `if-none-match: *\r\ncontent-length: 4000000\r\n\r\n`
    );
    sock.write(Buffer.alloc(50_000, 1));
    await new Promise((res) => setTimeout(res, 150));
    sock.destroy();
    expect(await waitFor(() => r.logs.some((l) => l.route === 'snapshot_put'))).toBe(true);
    expect(await waitFor(() => filesUnder(r.snapDir).length === 0)).toBe(true);
  });

  it('query body over the cap gets its 413 while the client is still sending', async () => {
    const r = await start();
    const sock = net.connect(r.port, '127.0.0.1');
    await new Promise<void>((res) => sock.once('connect', () => res()));
    let response = '';
    sock.on('data', (d) => (response += d.toString()));
    sock.on('error', () => undefined);
    sock.write(
      `POST /v1/repos/acme%2Fx/query HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${reader()}\r\n` +
        `transfer-encoding: chunked\r\n\r\n`
    );
    const chunk = Buffer.alloc(256 * 1024, 0x61);
    for (let i = 0; i < 8; i++) sock.write(`${chunk.length.toString(16)}\r\n${chunk.toString()}\r\n`); // 2 MiB, never terminated
    const got = await waitFor(() => response.startsWith('HTTP/1.1 413'), 3000);
    sock.destroy();
    expect(got).toBe(true);
  });

  it('a client that disconnects mid-download releases the snapshot stream', async () => {
    let served: PassThrough | null = null;
    const r = await start({
      wrapSnapshots: (s) =>
        Object.assign(Object.create(Object.getPrototypeOf(s)), s, {
          openGz: () => {
            served = new PassThrough();
            served.write(Buffer.alloc(64 * 1024, 1)); // some data, never ends
            return served;
          },
        }),
    });
    expect((await publish(r, 'acme/x')).status).toBe(201);
    const ac = new AbortController();
    const res = await fetch(`${r.base}/v1/repos/acme%2Fx/snapshot`, { headers: { authorization: `Bearer ${publisher()}` }, signal: ac.signal });
    expect(res.status).toBe(200);
    ac.abort();
    expect(await waitFor(() => served !== null && served.destroyed)).toBe(true);
  });

  it('registry failure while advancing: 500, and the uploaded files are removed', async () => {
    const r = await start({
      wrapRegistry: (m) =>
        Object.assign(Object.create(Object.getPrototypeOf(m)), m, {
          advance: async () => {
            throw new Error('connection terminated');
          },
        }),
    });
    const res = await publish(r, 'acme/x');
    expect(res.status).toBe(500);
    expect(filesUnder(r.snapDir)).toEqual([]);
  });

  it('GC failure after a successful advance still answers 201 (the publish landed)', async () => {
    const r = await start({
      wrapRegistry: (m) =>
        Object.assign(Object.create(Object.getPrototypeOf(m)), m, {
          listVersions: async () => {
            throw new Error('connection terminated');
          },
        }),
    });
    const res = await publish(r, 'acme/x');
    expect(res.status).toBe(201);
    const { version } = (await res.json()) as { version: string };
    expect((await r.registry.getRepo('acme/x'))?.currentVersion).toBe(version);
  });

  it('metricsPublic: true lets an unauthenticated scraper read /metrics', async () => {
    const r = await start({ metricsPublic: true });
    const res = await fetch(`${r.base}/metrics`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('cg_pool_open');
  });

  it('large uploads are not cut off by Node\'s 5-minute request timeout; idle sockets still time out', async () => {
    const r = await start();
    expect(r.server.requestTimeout).toBe(0);
    expect(r.server.headersTimeout).toBeGreaterThan(0);
    expect(r.server.headersTimeout).toBeLessThanOrEqual(60_000);
    expect(r.server.timeout).toBeGreaterThan(0);
  });
});

describe('validateSnapshotOffThread', () => {
  it('runs the integrity check off the event loop and rejects a corrupt snapshot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-vworker-'));
    parents.push(dir);
    const good = path.join(dir, 'good.db');
    const zlib = await import('zlib');
    fs.writeFileSync(good, zlib.gunzipSync(fs.readFileSync(fx.packed.gzPath)));

    let ticked = false;
    setImmediate(() => (ticked = true));
    const ok = await validateSnapshotOffThread(good);
    expect(ok.schemaVersion).toBeGreaterThan(0);
    expect(ticked).toBe(true); // the event loop turned while the check ran

    const bad = path.join(dir, 'bad.db');
    fs.copyFileSync(good, bad);
    const { db: h } = createDatabase(bad);
    h.exec('CREATE TABLE zz_padding (b BLOB);');
    const ins = h.prepare('INSERT INTO zz_padding VALUES (?)');
    for (let i = 0; i < 64; i++) ins.run(Buffer.alloc(4000, i));
    h.close();
    const buf = fs.readFileSync(bad);
    buf.fill(0x5a, buf.length - 4096 * 8 + 100, buf.length - 100);
    fs.writeFileSync(bad, buf);
    await expect(validateSnapshotOffThread(bad)).rejects.toBeInstanceOf(SnapshotInvalidError);
  });
});
