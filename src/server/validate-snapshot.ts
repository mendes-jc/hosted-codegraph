// SPDX-License-Identifier: MIT
/** Gate every uploaded snapshot before it can become a repo's current version. */

import { createDatabase } from '../db/sqlite-adapter';
import { getCurrentVersion, CURRENT_SCHEMA_VERSION } from '../db/migrations';

export class SnapshotInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotInvalidError';
  }
}

const REQUIRED_TABLES = ['nodes', 'edges', 'files', 'project_metadata'] as const;

/**
 * @param opts.integrityCheck run `PRAGMA quick_check` (reads every page). Do it once, at
 *   upload; the pool's per-open check skips it so a multi-GB snapshot never blocks
 *   the event loop on the query path.
 */
export function validateSnapshot(dbPath: string, opts: { integrityCheck?: boolean } = {}): { schemaVersion: number } {
  const integrityCheck = opts.integrityCheck ?? true;
  let db;
  try {
    db = createDatabase(dbPath, { readOnly: true }).db;
  } catch (err) {
    throw new SnapshotInvalidError(`snapshot is not a readable SQLite database: ${(err as Error).message}`);
  }
  try {
    if (integrityCheck) {
      let check: string;
      try {
        const row = db.prepare('PRAGMA quick_check').get() as Record<string, string> | undefined;
        check = row ? String(Object.values(row)[0]) : 'no result';
      } catch (err) {
        throw new SnapshotInvalidError(`snapshot is not a valid SQLite database: ${(err as Error).message}`);
      }
      if (check !== 'ok') throw new SnapshotInvalidError(`snapshot failed integrity check: ${check}`);
    }

    let present: Set<string>;
    try {
      present = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
      );
    } catch (err) {
      throw new SnapshotInvalidError(`snapshot is not a valid SQLite database: ${(err as Error).message}`);
    }
    const missing = REQUIRED_TABLES.filter((t) => !present.has(t));
    if (missing.length > 0) throw new SnapshotInvalidError(`snapshot is missing required tables: ${missing.join(', ')}`);

    let schemaVersion: number;
    try {
      schemaVersion = getCurrentVersion(db);
    } catch (err) {
      throw new SnapshotInvalidError(`snapshot has no readable schema version: ${(err as Error).message}`);
    }
    if (schemaVersion !== CURRENT_SCHEMA_VERSION) {
      throw new SnapshotInvalidError(
        `snapshot schema version ${schemaVersion} does not match this server's schema version ${CURRENT_SCHEMA_VERSION}; ` +
          `publish with a spannercg CLI that matches the server`
      );
    }
    return { schemaVersion };
  } finally {
    db.close();
  }
}

/** Worker body (plain CommonJS so it runs from both the TS sources and dist/). */
const QUICK_CHECK_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let out;
try {
  const db = new DatabaseSync(workerData, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    out = { ok: true, check: row ? String(Object.values(row)[0]) : 'no result' };
  } finally {
    db.close();
  }
} catch (e) {
  out = { ok: false, error: String((e && e.message) || e) };
}
parentPort.postMessage(out);
`;

/**
 * validateSnapshot with the full-page integrity check run in a worker thread, so
 * checking a multi-GB upload never stalls every other request on the event loop.
 */
export async function validateSnapshotOffThread(dbPath: string): Promise<{ schemaVersion: number }> {
  const { Worker } = await import('worker_threads');
  const res = await new Promise<{ ok: boolean; check?: string; error?: string }>((resolve, reject) => {
    const w = new Worker(QUICK_CHECK_WORKER, { eval: true, workerData: dbPath, stderr: true });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (code) => {
      if (code !== 0) reject(new Error(`integrity-check worker exited with code ${code}`));
    });
  });
  if (!res.ok) throw new SnapshotInvalidError(`snapshot is not a valid SQLite database: ${res.error}`);
  if (res.check !== 'ok') throw new SnapshotInvalidError(`snapshot failed integrity check: ${res.check}`);
  return validateSnapshot(dbPath, { integrityCheck: false });
}
