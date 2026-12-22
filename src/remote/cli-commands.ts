// SPDX-License-Identifier: MIT
/**
 * Bodies of the cg-server CLI commands (kept out of bin/codegraph.ts):
 *   publish  — pack this clone's index and make it the repo's current snapshot (compare-and-set)
 *   pull     — replace this clone's index with the server's current snapshot
 *   login / connect --server — machine setup for engineers
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { readCommittedRepoId } from '../db/attach-resolver';
import { getCodeGraphDir } from '../directory';
import { getDatabasePath } from '../db';
import { FileLock } from '../utils';
import { packSnapshot, unpackSnapshot, readServerVersion, writeServerVersion } from './snapshot-pack';
import { createDatabase } from '../db/sqlite-adapter';
import { readVerifiedSource } from '../db/spanner-push';
import type { FileRecord } from '../types';
import { ServerError, type ServerClient } from './server-client';
import { writeServerProfile, type ServerProfile } from './server-profile';
import { deviceLogin } from './oidc-client';

function requireRepoId(projectRoot: string): string {
  const repoId = readCommittedRepoId(projectRoot);
  if (!repoId) {
    throw new Error(
      `No repo id for ${projectRoot} — commit a repoId in spannercg.json (e.g. {"repoId": "team/service"}) so every clone and CI agree on it.`
    );
  }
  return repoId;
}

export async function runPublish(
  projectRoot: string,
  opts: { includeSource: boolean },
  client: ServerClient
): Promise<{ version: string }> {
  const repoId = requireRepoId(projectRoot);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-publish-'));
  try {
    const packed = await packSnapshot(projectRoot, { includeSource: opts.includeSource, outDir });
    let result: { version: string };
    try {
      result = await client.uploadSnapshot(repoId, packed, readServerVersion(projectRoot));
    } catch (err) {
      if (err instanceof ServerError && err.code === 'version_conflict') {
        throw new Error(`The server has a newer snapshot of ${repoId}. Run: spannercg pull && spannercg sync && spannercg publish`);
      }
      throw err;
    }
    writeServerVersion(projectRoot, result.version);
    return result;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

export async function runPull(
  projectRoot: string,
  opts: { force: boolean },
  client: ServerClient
): Promise<'updated' | 'not-modified'> {
  const repoId = requireRepoId(projectRoot);
  const dbPath = getDatabasePath(projectRoot);
  const marker = readServerVersion(projectRoot);
  const hasLocal = fs.existsSync(dbPath);
  if (hasLocal && !marker && !opts.force) {
    throw new Error(
      `${projectRoot} has a local index that was not pulled from ${client.label}; pulling would replace it. ` +
        `Re-run with --force to replace it with the server's snapshot of ${repoId}.`
    );
  }

  const dir = getCodeGraphDir(projectRoot);
  fs.mkdirSync(dir, { recursive: true });
  // Same lock as index/sync/the MCP server's writer: refuses while another process writes.
  const lock = new FileLock(path.join(dir, 'spannercg.lock'));
  lock.acquire();
  const gz = path.join(dir, `server-snapshot.${randomUUID()}.gz`);
  const staging = `${dbPath}.pulled-${randomUUID()}`;
  try {
    const res = await client.downloadSnapshot(repoId, gz, hasLocal && marker ? marker : undefined);
    if (res === 'not-modified') return 'not-modified';
    // Everything that can fail happens on the staging copy; the live index (and its WAL)
    // is only touched in the final delete + rename.
    await unpackSnapshot(gz, staging);
    restampFromCheckout(projectRoot, staging);
    // A stale WAL from the old index must not be replayed onto the new file.
    for (const side of ['-wal', '-shm', '-journal']) fs.rmSync(dbPath + side, { force: true });
    fs.renameSync(staging, dbPath);
    writeServerVersion(projectRoot, res.version);
    return 'updated';
  } finally {
    fs.rmSync(gz, { force: true });
    fs.rmSync(staging, { force: true });
    lock.release();
  }
}

/**
 * The pulled graph carries the publisher's file sizes/mtimes, so every sync would read
 * and hash every file (and never update the stats when the content matches). Re-stamp
 * each file whose content in THIS checkout matches the graph's hash; anything else keeps
 * the publisher's stats and is re-checked by the next sync as usual.
 */
function restampFromCheckout(projectRoot: string, dbFile: string): void {
  const { db } = createDatabase(dbFile);
  try {
    const rows = db.prepare('SELECT path, content_hash AS contentHash FROM files').all() as Array<Pick<FileRecord, 'path' | 'contentHash'>>;
    const update = db.prepare('UPDATE files SET size = ?, modified_at = ? WHERE path = ?');
    db.transaction(() => {
      for (const r of rows) {
        if (readVerifiedSource(projectRoot, r as FileRecord) === null) continue;
        const st = fs.statSync(path.join(projectRoot, r.path));
        update.run(st.size, Math.floor(st.mtimeMs), r.path);
      }
    })();
  } finally {
    db.close();
  }
}

/** `spannercg login`: device login against the configured profile. */
export async function runLogin(profile: ServerProfile, print: (line: string) => void): Promise<void> {
  await deviceLogin(profile, (uri, code) => {
    print(`Open ${uri} and confirm the code ${code}`);
  });
  print(`Logged in to ${profile.url}.`);
}

/** `spannercg connect --server`: save the profile, log in, and show what the server serves. */
export async function runConnectServer(
  profile: ServerProfile,
  client: ServerClient,
  print: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const saved = writeServerProfile(profile, env);
  print(`Saved the cg-server profile to ${saved}.`);
  await runLogin(profile, print);
  const repos = await client.listRepos();
  print(`${client.label} serves ${repos.length} repo${repos.length === 1 ? '' : 's'}.`);
  print('Next: run `spannercg install` to wire up your agents.');
}
