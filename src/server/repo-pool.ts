// SPDX-License-Identifier: MIT
/**
 * Read-only SQLite handles over materialized snapshots, LRU-bounded.
 * One open handle per (repo, version). Asking for a newer version of a repo
 * retires that repo's older handle. Retired/evicted handles close after a
 * short grace period so a request that already holds one can finish.
 */

import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { SqliteStore } from '../db/sqlite-store';
import type { SnapshotStore } from './snapshot-store';
import { validateSnapshot } from './validate-snapshot';

export class SnapshotHandle {
  readonly store: SqliteStore;
  readonly queries: QueryBuilder;
  private closed = false;
  private readonly hasContents: boolean;

  constructor(readonly repoId: string, readonly version: string, private readonly db: SqliteDatabase) {
    this.queries = new QueryBuilder(db);
    this.store = new SqliteStore(this.queries);
    this.hasContents = !!db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'file_contents'")
      .get();
  }

  getFileContents(paths: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!this.hasContents || paths.length === 0) return out;
    const stmt = this.db.prepare('SELECT content FROM file_contents WHERE path = ?');
    for (const p of paths) {
      if (typeof p !== 'string') continue;
      const row = stmt.get(p) as { content: string } | undefined;
      if (row) out.set(p, row.content);
    }
    return out;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export class RepoPool {
  /** key `repoId@version` → handle; Map order = LRU order (oldest first). */
  private readonly handles = new Map<string, SnapshotHandle>();
  private readonly opening = new Map<string, Promise<SnapshotHandle>>();
  /** Per-repo open generation: the gen of the latest open STARTED, and of the handle now pooled. */
  private readonly startedGen = new Map<string, number>();
  private readonly pooledGen = new Map<string, number>();

  /** @param graceMs delay before closing a retired handle (0 = close immediately). */
  constructor(
    private readonly snapshots: SnapshotStore,
    private readonly capacity: number,
    private readonly graceMs = 2_000
  ) {}

  async get(repoId: string, version: string): Promise<SnapshotHandle> {
    const key = `${repoId}@${version}`;
    const hit = this.handles.get(key);
    if (hit) {
      this.handles.delete(key);
      this.handles.set(key, hit);
      return hit;
    }
    const inFlight = this.opening.get(key);
    if (inFlight) return inFlight;
    const gen = (this.startedGen.get(repoId) ?? 0) + 1;
    this.startedGen.set(repoId, gen);
    const p = (async () => {
      const dbPath = await this.snapshots.materialize(repoId, version);
      validateSnapshot(dbPath, { integrityCheck: false }); // full check ran at upload
      const h = new SnapshotHandle(repoId, version, createDatabase(dbPath, { readOnly: true }).db);
      if (gen < (this.pooledGen.get(repoId) ?? 0)) {
        // A newer open for this repo finished first: serve this request, keep the newer handle pooled.
        this.retire(h);
        return h;
      }
      this.pooledGen.set(repoId, gen);
      for (const [k, old] of this.handles) {
        if (old.repoId === repoId) {
          this.handles.delete(k);
          this.retire(old);
        }
      }
      this.handles.set(key, h);
      while (this.handles.size > this.capacity) {
        const [oldestKey, oldest] = this.handles.entries().next().value as [string, SnapshotHandle];
        this.handles.delete(oldestKey);
        this.retire(oldest);
      }
      return h;
    })();
    this.opening.set(key, p);
    try {
      return await p;
    } finally {
      this.opening.delete(key);
    }
  }

  evict(repoId: string): void {
    this.pooledGen.delete(repoId);
    for (const [k, h] of this.handles) {
      if (h.repoId === repoId) {
        this.handles.delete(k);
        this.retire(h);
      }
    }
  }

  size(): number {
    return this.handles.size;
  }

  close(): void {
    for (const h of this.handles.values()) h.close();
    this.handles.clear();
  }

  private retire(h: SnapshotHandle): void {
    if (this.graceMs <= 0) {
      h.close();
      return;
    }
    setTimeout(() => h.close(), this.graceMs).unref();
  }
}
