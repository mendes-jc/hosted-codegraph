// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as zlib from 'zlib';
import CodeGraph from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { validateSnapshot, SnapshotInvalidError } from '../src/server/validate-snapshot';
import { RepoPool } from '../src/server/repo-pool';
import { dispatchQuery, MethodNotAllowedError } from '../src/server/dispatch';
import { packedFixture, FIXTURE_FILES } from './helpers/server-fixture';

const V1 = '0f8e1c2a-1111-4222-8333-444455556666';
const V2 = '1a2b3c4d-5555-4666-8777-888899990000';
const V3 = '2b3c4d5e-6666-4777-8888-999900001111';

let root: string;
let store: LocalDiskSnapshotStore;
let fx1: Awaited<ReturnType<typeof packedFixture>>;
let fx2: Awaited<ReturnType<typeof packedFixture>>;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pool-'));
  store = new LocalDiskSnapshotStore(root);
  fx1 = await packedFixture();
  fx2 = await packedFixture({ ...FIXTURE_FILES, 'd.ts': 'export function added(): number { return 4; }\n' });
  await store.put('acme/fx', V1, fs.createReadStream(fx1.packed.gzPath), 1 << 30);
  await store.put('acme/fx', V2, fs.createReadStream(fx2.packed.gzPath), 1 << 30);
});

afterAll(() => {
  fx1?.cleanup();
  fx2?.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Copy V1's db, mutate it, gzip-store it as `version`. */
async function storeMutated(version: string, mutate: (dbPath: string) => void): Promise<string> {
  const src = await store.materialize('acme/fx', V1);
  const tmp = path.join(root, `mut-${version}.db`);
  fs.copyFileSync(src, tmp);
  mutate(tmp);
  fs.writeFileSync(tmp + '.gz', zlib.gzipSync(fs.readFileSync(tmp)));
  await store.put('acme/fx', version, fs.createReadStream(tmp + '.gz'), 1 << 30);
  return store.materialize('acme/fx', version);
}

describe('validateSnapshot', () => {
  it('accepts a packed snapshot', async () => {
    const p = await store.materialize('acme/fx', V1);
    expect(validateSnapshot(p).schemaVersion).toBeGreaterThan(0);
  });

  it('rejects schema skew naming both versions', async () => {
    const p = await storeMutated(V3, (db) => {
      const { db: h } = createDatabase(db);
      h.exec('DELETE FROM schema_versions');
      h.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (9, 0, ?)').run('old');
      h.close();
    });
    let err: unknown;
    try { validateSnapshot(p); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SnapshotInvalidError);
    expect(String((err as Error).message)).toMatch(/9/);
    expect(String((err as Error).message)).toMatch(/10/);
    await store.delete('acme/fx', V3);
  });

  it('rejects a truncated file', async () => {
    const src = await store.materialize('acme/fx', V1);
    const bad = path.join(root, 'truncated.db');
    fs.writeFileSync(bad, fs.readFileSync(src).subarray(0, 4096));
    expect(() => validateSnapshot(bad)).toThrow(SnapshotInvalidError);
  });

  it('rejects a non-SQLite file', () => {
    const bad = path.join(root, 'garbage.db');
    fs.writeFileSync(bad, 'not a database at all'.repeat(100));
    expect(() => validateSnapshot(bad)).toThrow(SnapshotInvalidError);
  });

  it('rejects a snapshot missing a required table', async () => {
    const p = await storeMutated(V3, (db) => {
      const { db: h } = createDatabase(db);
      h.exec('DROP TABLE project_metadata');
      h.close();
    });
    expect(() => validateSnapshot(p)).toThrow(/project_metadata/);
    await store.delete('acme/fx', V3);
  });
});

describe('RepoPool + dispatch', () => {
  it('dispatch getNodesByName returns the same nodes as a local SqliteStore', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const h = await pool.get('acme/fx', V1);
      const remote = await dispatchQuery(h, 'getNodesByName', ['middle'], undefined);
      const local = await CodeGraph.open(fx1.dir);
      try {
        const expected = await (local as unknown as { store: { getNodesByName(n: string): Promise<unknown> } }).store.getNodesByName('middle');
        expect(remote).toEqual(expected);
        expect((remote as unknown[]).length).toBe(1);
      } finally {
        local.close();
      }
    } finally {
      pool.close();
    }
  });

  it('dispatch rejects setMetadata, __proto__ and unknown names', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const h = await pool.get('acme/fx', V1);
      for (const m of ['setMetadata', '__proto__', 'constructor', 'close', 'rebind', 'nope']) {
        await expect(dispatchQuery(h, m, [], undefined), m).rejects.toBeInstanceOf(MethodNotAllowedError);
      }
    } finally {
      pool.close();
    }
  });

  it('getFileContents returns stored bodies', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const h = await pool.get('acme/fx', V1);
      const m = (await dispatchQuery(h, 'getFileContents', [['a.ts', 'missing.ts']], undefined)) as Map<string, string>;
      expect(m).toEqual(new Map([['a.ts', FIXTURE_FILES['a.ts']]]));
    } finally {
      pool.close();
    }
  });

  it('projectNameTokens are applied to the snapshot query builder before the call', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const h = await pool.get('acme/fx', V1);
      await dispatchQuery(h, 'getNodesByName', ['main'], ['fixture', 'proj']);
      expect([...h.queries.getProjectNameTokens()]).toEqual(['fixture', 'proj']);
      await dispatchQuery(h, 'getNodesByName', ['main'], undefined);
      expect(h.queries.getProjectNameTokens().size).toBe(0);
    } finally {
      pool.close();
    }
  });

  it('pool returns the new version after republish and closes the old handle', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const h1 = await pool.get('acme/fx', V1);
      expect(await dispatchQuery(h1, 'getNodesByName', ['added'], undefined)).toEqual([]);
      const h2 = await pool.get('acme/fx', V2);
      expect(h1.isClosed()).toBe(true);
      expect((await dispatchQuery(h2, 'getNodesByName', ['added'], undefined)) as unknown[]).toHaveLength(1);
      expect(pool.size()).toBe(1);
    } finally {
      pool.close();
    }
  });

  it('concurrent gets of the same key share one handle', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const [a, b] = await Promise.all([pool.get('acme/fx', V1), pool.get('acme/fx', V1)]);
      expect(a).toBe(b);
    } finally {
      pool.close();
    }
  });

  it('pool evicts least-recently-used beyond capacity and closes it', async () => {
    await store.put('acme/other', V1, fs.createReadStream(fx1.packed.gzPath), 1 << 30);
    await store.put('acme/third', V1, fs.createReadStream(fx1.packed.gzPath), 1 << 30);
    const pool = new RepoPool(store, 2, 0);
    try {
      const a = await pool.get('acme/fx', V1);
      const b = await pool.get('acme/other', V1);
      await pool.get('acme/fx', V1); // touch a → b is now LRU
      await pool.get('acme/third', V1);
      expect(pool.size()).toBe(2);
      expect(b.isClosed()).toBe(true);
      expect(a.isClosed()).toBe(false);
    } finally {
      pool.close();
    }
  });

  it('evict(repoId) closes and forgets every handle of that repo', async () => {
    const pool = new RepoPool(store, 4, 0);
    try {
      const h = await pool.get('acme/fx', V1);
      pool.evict('acme/fx');
      expect(h.isClosed()).toBe(true);
      expect(pool.size()).toBe(0);
    } finally {
      pool.close();
    }
  });
});

describe('RepoPool review fixes', () => {
  it('an older version finishing its open after a newer one does not displace the newer handle', async () => {
    let releaseV1!: () => void;
    const v1Gate = new Promise<void>((r) => (releaseV1 = r));
    const gated = {
      ...store,
      materialize: async (repo: string, v: string) => {
        if (v === V1) await v1Gate;
        return store.materialize(repo, v);
      },
    } as unknown as LocalDiskSnapshotStore;
    const pool = new RepoPool(gated, 4, 0);
    try {
      const p1 = pool.get('acme/fx', V1);
      const h2 = await pool.get('acme/fx', V2);
      releaseV1();
      const h1 = await p1;
      expect(h2.isClosed()).toBe(false);
      expect(pool.size()).toBe(1);
      expect(await pool.get('acme/fx', V2)).toBe(h2);
      expect(h1.isClosed()).toBe(true); // stale open is not kept
    } finally {
      pool.close();
    }
  });

  it('pool opens skip the full-page integrity check (done at upload); validateSnapshot can still run it', async () => {
    // A snapshot whose LAST pages are corrupt: structure reads (sqlite_master, schema_versions) still work.
    const p = await storeMutated(V3, (db) => {
      const { db: h } = createDatabase(db);
      h.exec('CREATE TABLE zz_padding (b BLOB); ');
      const ins = h.prepare('INSERT INTO zz_padding VALUES (?)');
      for (let i = 0; i < 64; i++) ins.run(Buffer.alloc(4000, i));
      h.close();
      const buf = fs.readFileSync(db);
      buf.fill(0x5a, buf.length - 4096 * 8 + 100, buf.length - 100); // scribble inside the tail pages
      fs.writeFileSync(db, buf);
    });
    expect(() => validateSnapshot(p)).toThrow(SnapshotInvalidError);
    expect(validateSnapshot(p, { integrityCheck: false }).schemaVersion).toBeGreaterThan(0);
    const pool = new RepoPool(store, 4, 0);
    try {
      const h = await pool.get('acme/fx', V3);
      expect(h.isClosed()).toBe(false);
    } finally {
      pool.close();
      await store.delete('acme/fx', V3);
    }
  });
});
