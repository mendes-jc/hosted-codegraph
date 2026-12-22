// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { MemoryServerRegistry, type ServerRegistry, type SnapshotMeta } from '../src/server/registry';
import { PostgresServerRegistry } from '../src/server/registry-pg';

function meta(version: string, extra: Partial<SnapshotMeta> = {}): SnapshotMeta {
  return {
    version,
    headSha: 'a'.repeat(40),
    languages: ['typescript'],
    extractorVersion: '0.1.19',
    schemaVersion: 10,
    sizeBytes: 1234,
    ...extra,
  };
}

const PG_URL = process.env.CG_TEST_DATABASE_URL;
const pgRegistries: PostgresServerRegistry[] = [];

const impls: Array<[string, () => Promise<ServerRegistry>, boolean]> = [
  ['memory', async () => new MemoryServerRegistry(), true],
  [
    'postgres',
    async () => {
      const r = await PostgresServerRegistry.connect(PG_URL!);
      await r.truncateForTests();
      pgRegistries.push(r);
      return r;
    },
    !!PG_URL,
  ],
];

afterAll(async () => {
  for (const r of pgRegistries) await r.close();
});

for (const [name, make, enabled] of impls) {
  describe.skipIf(!enabled)(`ServerRegistry contract (${name})`, () => {
    let reg: ServerRegistry;
    beforeEach(async () => {
      reg = await make();
    });

    it('advance with expected null creates the repo; again with null → conflict', async () => {
      const v1 = randomUUID();
      expect(await reg.advance('acme/x', null, meta(v1))).toEqual({ previous: null });
      const row = await reg.getRepo('acme/x');
      expect(row).toMatchObject({ repoId: 'acme/x', currentVersion: v1, languages: ['typescript'], schemaVersion: 10, sizeBytes: 1234 });
      expect(typeof row!.updatedAt).toBe('string');
      expect(Number.isNaN(Date.parse(row!.updatedAt))).toBe(false);
      expect(await reg.advance('acme/x', null, meta(randomUUID()))).toBe('conflict');
      expect((await reg.getRepo('acme/x'))!.currentVersion).toBe(v1);
    });

    it('advance with a stale expected → conflict, row unchanged; with current → moves', async () => {
      const v1 = randomUUID();
      const v2 = randomUUID();
      await reg.advance('acme/x', null, meta(v1));
      expect(await reg.advance('acme/x', randomUUID(), meta(v2))).toBe('conflict');
      expect((await reg.getRepo('acme/x'))!.currentVersion).toBe(v1);
      expect(await reg.advance('acme/x', v1, meta(v2, { headSha: null, languages: [] }))).toEqual({ previous: v1 });
      expect(await reg.getRepo('acme/x')).toMatchObject({ currentVersion: v2, headSha: null, languages: [] });
    });

    it('advance with a non-null expected on a missing repo → conflict', async () => {
      expect(await reg.advance('acme/none', randomUUID(), meta(randomUUID()))).toBe('conflict');
      expect(await reg.getRepo('acme/none')).toBeNull();
    });

    it('two concurrent advances from the same expected: exactly one wins', async () => {
      const v1 = randomUUID();
      await reg.advance('acme/x', null, meta(v1));
      const results = await Promise.all([
        reg.advance('acme/x', v1, meta(randomUUID())),
        reg.advance('acme/x', v1, meta(randomUUID())),
      ]);
      expect(results.filter((r) => r === 'conflict')).toHaveLength(1);
      const creates = await Promise.all([
        reg.advance('acme/new', null, meta(randomUUID())),
        reg.advance('acme/new', null, meta(randomUUID())),
      ]);
      expect(creates.filter((r) => r === 'conflict')).toHaveLength(1);
    });

    it('listVersions newest first; forgetVersions removes them', async () => {
      const [v1, v2, v3] = [randomUUID(), randomUUID(), randomUUID()];
      await reg.advance('acme/x', null, meta(v1));
      await reg.advance('acme/x', v1, meta(v2));
      await reg.advance('acme/x', v2, meta(v3));
      expect(await reg.listVersions('acme/x')).toEqual([v3, v2, v1]);
      await reg.forgetVersions('acme/x', [v1]);
      expect(await reg.listVersions('acme/x')).toEqual([v3, v2]);
    });

    it('listRepos is ordered by repoId', async () => {
      await reg.advance('zeta/z', null, meta(randomUUID()));
      await reg.advance('acme/a', null, meta(randomUUID()));
      expect((await reg.listRepos()).map((r) => r.repoId)).toEqual(['acme/a', 'zeta/z']);
    });

    it('dropRepo returns every version and removes the row', async () => {
      const [v1, v2] = [randomUUID(), randomUUID()];
      await reg.advance('acme/x', null, meta(v1));
      await reg.advance('acme/x', v1, meta(v2));
      expect((await reg.dropRepo('acme/x')).sort()).toEqual([v1, v2].sort());
      expect(await reg.getRepo('acme/x')).toBeNull();
      expect(await reg.listVersions('acme/x')).toEqual([]);
      expect(await reg.dropRepo('acme/x')).toEqual([]);
    });

    it('ping resolves', async () => {
      await reg.ping();
    });
  });
}

describe.skipIf(!PG_URL)('PostgresServerRegistry review fixes', () => {
  it('dropRepo racing an uncommitted advance still returns and removes the new version', async () => {
    const { Client } = await import('pg');
    const reg = await PostgresServerRegistry.connect(PG_URL!);
    pgRegistries.push(reg);
    await reg.truncateForTests();
    const [v1, v2] = [randomUUID(), randomUUID()];
    await reg.advance('acme/race', null, meta(v1));
    const other = new Client({ connectionString: PG_URL });
    await other.connect();
    try {
      // Simulate an advance in flight: row locked, v2 inserted, not yet committed.
      await other.query('BEGIN');
      await other.query("UPDATE repos SET current_version = $1 WHERE repo_id = 'acme/race'", [v2]);
      await other.query("INSERT INTO snapshot_versions (repo_id, version) VALUES ('acme/race', $1)", [v2]);
      const drop = reg.dropRepo('acme/race');
      await new Promise((r) => setTimeout(r, 150));
      await other.query('COMMIT');
      expect((await drop).sort()).toEqual([v1, v2].sort());
      expect(await reg.listVersions('acme/race')).toEqual([]);
      expect(await reg.getRepo('acme/race')).toBeNull();
    } finally {
      await other.end();
    }
  });

  it('an idle-client pool error is reported, not thrown (a Postgres restart must not crash the server)', async () => {
    const seen: Error[] = [];
    const reg = await PostgresServerRegistry.connect(PG_URL!, { onError: (e) => seen.push(e) });
    pgRegistries.push(reg);
    const pool = (reg as unknown as { pool: import('events').EventEmitter }).pool;
    expect(() => pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
    expect(seen.map((e) => e.message)).toEqual(['terminating connection due to administrator command']);
  });
});
