// SPDX-License-Identifier: MIT
/**
 * Pack a local graph index into a self-contained snapshot for cg-server, and
 * unpack a downloaded one. The live `.spannercg/spannercg.db` is never
 * modified: `VACUUM INTO` copies a consistent single file (WAL contents
 * included) from a read-only connection, and every change after that —
 * journal mode, stored source bodies — is made on the copy.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { execFileSync } from 'child_process';
import { pipeline } from 'stream/promises';
import { randomUUID } from 'crypto';
import { createDatabase } from '../db/sqlite-adapter';
import { getCurrentVersion } from '../db/migrations';
import { getDatabasePath } from '../db';
import { getCodeGraphDir } from '../directory';
import { readVerifiedSource } from '../db/spanner-push';
import type { FileRecord } from '../types';

export interface PackedSnapshot {
  gzPath: string;
  sizeBytes: number;
  headSha: string | null;
  languages: string[];
  extractorVersion: string | null;
  schemaVersion: number;
}

/** Marker inside `.spannercg/`: the server version this index was last published as or pulled from. */
export const SERVER_VERSION_FILE = 'server-version';

const GIT_TIMEOUT_MS = 5_000;

function gitHeadSha(projectRoot: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    return /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

export async function packSnapshot(
  projectRoot: string,
  opts: { includeSource: boolean; outDir: string }
): Promise<PackedSnapshot> {
  const livePath = getDatabasePath(projectRoot);
  if (!fs.existsSync(livePath)) {
    throw new Error(`No local index at ${livePath} — run \`spannercg index\` first.`);
  }
  fs.mkdirSync(opts.outDir, { recursive: true });
  const dbPath = path.join(opts.outDir, 'snapshot.db');
  const gzPath = dbPath + '.gz';
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(gzPath, { force: true });

  // 1. Consistent copy from a read-only connection.
  const live = createDatabase(livePath, { readOnly: true }).db;
  try {
    // A running daemon/MCP server may hold the lock briefly (checkpoint on
    // close, WAL restart); wait like every other connection in the codebase.
    live.exec('PRAGMA busy_timeout = 5000');
    live.prepare('VACUUM INTO ?').run(dbPath);
  } finally {
    live.close();
  }

  // 2. Finish the copy: single-file journal, stored source bodies.
  const copy = createDatabase(dbPath).db;
  let languages: string[];
  let extractorVersion: string | null;
  let schemaVersion: number;
  try {
    copy.exec('PRAGMA journal_mode=DELETE');
    // A pulled index already carries the bodies it was published with; they may be stale.
    copy.exec('DROP TABLE IF EXISTS file_contents');
    if (opts.includeSource) {
      copy.exec(
        'CREATE TABLE file_contents (path TEXT PRIMARY KEY, content TEXT NOT NULL, content_hash TEXT NOT NULL)'
      );
      const files = copy.prepare('SELECT path, content_hash AS contentHash FROM files').all() as Array<
        Pick<FileRecord, 'path' | 'contentHash'>
      >;
      const insert = copy.prepare('INSERT INTO file_contents (path, content, content_hash) VALUES (?, ?, ?)');
      copy.transaction(() => {
        for (const f of files) {
          const text = readVerifiedSource(projectRoot, f as FileRecord);
          if (text !== null) insert.run(f.path, text, f.contentHash);
        }
      })();
    }
    languages = (copy.prepare('SELECT DISTINCT language FROM files ORDER BY language').all() as Array<{ language: string }>)
      .map((r) => r.language);
    const ver = copy.prepare("SELECT value FROM project_metadata WHERE key = 'indexed_with_version'").get() as
      | { value: string }
      | undefined;
    extractorVersion = ver?.value ?? null;
    schemaVersion = getCurrentVersion(copy);
  } finally {
    copy.close();
  }

  // 3. Compress, then drop the uncompressed copy.
  await pipeline(fs.createReadStream(dbPath), zlib.createGzip(), fs.createWriteStream(gzPath));
  fs.rmSync(dbPath, { force: true });

  return {
    gzPath,
    sizeBytes: fs.statSync(gzPath).size,
    headSha: gitHeadSha(projectRoot),
    languages,
    extractorVersion,
    schemaVersion,
  };
}

/** Decompress to a unique `<dest>.<uuid>.tmp`, then rename over `dest` (readers never see a partial file). */
export async function unpackSnapshot(gzPath: string, destDbPath: string): Promise<void> {
  const tmp = `${destDbPath}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(destDbPath), { recursive: true });
  try {
    await pipeline(fs.createReadStream(gzPath), zlib.createGunzip(), fs.createWriteStream(tmp));
    fs.renameSync(tmp, destDbPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function markerPath(projectRoot: string): string {
  return path.join(getCodeGraphDir(projectRoot), SERVER_VERSION_FILE);
}

export function readServerVersion(projectRoot: string): string | null {
  try {
    const v = fs.readFileSync(markerPath(projectRoot), 'utf-8').trim();
    return v || null;
  } catch {
    return null;
  }
}

export function writeServerVersion(projectRoot: string, v: string): void {
  const p = markerPath(projectRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, v + '\n');
}
