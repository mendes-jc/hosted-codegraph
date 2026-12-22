// SPDX-License-Identifier: MIT
/** Postgres implementation of the cg-server registry. */

import * as fs from 'fs';
import * as path from 'path';
import { Pool, type PoolClient } from 'pg';
import type { ServerRegistry, ServerRepoRow, SnapshotMeta } from './registry';

/** Arbitrary constant: serializes concurrent schema setup across server replicas. */
const SCHEMA_LOCK_KEY = 7_400_001;

interface RepoDbRow {
  repo_id: string;
  current_version: string;
  head_sha: string | null;
  languages: string[];
  extractor_version: string | null;
  schema_version: number;
  size_bytes: string; // BIGINT arrives as string
  updated_at: Date;
}

function toRow(r: RepoDbRow): ServerRepoRow {
  return {
    repoId: r.repo_id,
    currentVersion: r.current_version,
    headSha: r.head_sha,
    languages: r.languages ?? [],
    extractorVersion: r.extractor_version,
    schemaVersion: r.schema_version,
    sizeBytes: Number(r.size_bytes),
    updatedAt: r.updated_at.toISOString(),
  };
}

export class PostgresServerRegistry implements ServerRegistry {
  private constructor(private readonly pool: Pool) {}

  /** @param opts.onError receives errors from idle pooled clients (e.g. a Postgres restart);
   *  without a listener pg-pool's 'error' emit would crash the process. */
  static async connect(url: string, opts: { onError?: (err: Error) => void } = {}): Promise<PostgresServerRegistry> {
    const pool = new Pool({ connectionString: url, max: 10 });
    pool.on('error', (err) => {
      if (opts.onError) opts.onError(err);
      else console.error(`[cg-server] postgres pool error: ${err.message}`);
    });
    const reg = new PostgresServerRegistry(pool);
    try {
      await reg.tx(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_KEY]);
        await c.query(fs.readFileSync(path.join(__dirname, 'schema.server.sql'), 'utf-8'));
      });
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw err;
    }
    return reg;
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  async listRepos(): Promise<ServerRepoRow[]> {
    const { rows } = await this.pool.query<RepoDbRow>('SELECT * FROM repos ORDER BY repo_id COLLATE "C"');
    return rows.map(toRow);
  }

  async getRepo(repoId: string): Promise<ServerRepoRow | null> {
    const { rows } = await this.pool.query<RepoDbRow>('SELECT * FROM repos WHERE repo_id = $1', [repoId]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  async advance(repoId: string, expected: string | null, next: SnapshotMeta): Promise<{ previous: string | null } | 'conflict'> {
    const vals = [repoId, next.version, next.headSha, next.languages, next.extractorVersion, next.schemaVersion, next.sizeBytes];
    return this.tx(async (c) => {
      let moved: number;
      if (expected === null) {
        const r = await c.query(
          `INSERT INTO repos (repo_id, current_version, head_sha, languages, extractor_version, schema_version, size_bytes)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (repo_id) DO NOTHING`,
          vals
        );
        moved = r.rowCount ?? 0;
      } else {
        const r = await c.query(
          `UPDATE repos SET current_version = $2, head_sha = $3, languages = $4, extractor_version = $5,
                  schema_version = $6, size_bytes = $7, updated_at = now()
           WHERE repo_id = $1 AND current_version = $8`,
          [...vals, expected]
        );
        moved = r.rowCount ?? 0;
      }
      if (moved === 0) return 'conflict' as const;
      await c.query('INSERT INTO snapshot_versions (repo_id, version) VALUES ($1, $2) ON CONFLICT DO NOTHING', [repoId, next.version]);
      return { previous: expected };
    });
  }

  async listVersions(repoId: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ version: string }>(
      'SELECT version FROM snapshot_versions WHERE repo_id = $1 ORDER BY seq DESC',
      [repoId]
    );
    return rows.map((r) => r.version);
  }

  async forgetVersions(repoId: string, versions: string[]): Promise<void> {
    if (versions.length === 0) return;
    await this.pool.query('DELETE FROM snapshot_versions WHERE repo_id = $1 AND version = ANY($2)', [repoId, versions]);
  }

  async dropRepo(repoId: string): Promise<string[]> {
    return this.tx(async (c) => {
      // Lock/delete the repo row FIRST: this waits for any in-flight advance to commit, and the
      // next statement (a fresh READ COMMITTED snapshot) then sees the version it inserted.
      await c.query('DELETE FROM repos WHERE repo_id = $1', [repoId]);
      const { rows } = await c.query<{ version: string }>('DELETE FROM snapshot_versions WHERE repo_id = $1 RETURNING version', [repoId]);
      return rows.map((r) => r.version);
    });
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Test helper: empty both tables. */
  async truncateForTests(): Promise<void> {
    await this.pool.query('TRUNCATE repos, snapshot_versions');
  }
}
