// SPDX-License-Identifier: MIT
/**
 * Versioned per-repo snapshot storage for cg-server.
 *
 * LocalDiskSnapshotStore layout (repo ids are hashed, so no user input ever
 * becomes a path component):
 *   <root>/snapshots/<sha256(repoId)[0:32]>/<version>.db.gz   (as uploaded)
 *   <root>/cache/<sha256(repoId)[0:32]>/<version>.db         (decompressed, for SQLite)
 * Every write goes to a `.part` file first and is renamed into place.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { createHash, randomUUID } from 'crypto';
import { Transform, type TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import { isValidRepoId } from './repo-id';

export interface SnapshotStore {
  /** Store an uploaded gzip snapshot. Throws PayloadTooLargeError past `maxBytes` (compressed). */
  put(repoId: string, version: string, gz: NodeJS.ReadableStream, maxBytes: number): Promise<{ sizeBytes: number }>;
  openGz(repoId: string, version: string): NodeJS.ReadableStream;
  /** Decompressed .db path in the cache; idempotent. */
  materialize(repoId: string, version: string): Promise<string>;
  /** Remove the snapshot and its cache copy; idempotent. */
  delete(repoId: string, version: string): Promise<void>;
  ping(): Promise<void>;
}

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

const VERSION_RE = /^[0-9a-f-]{36}$/;
/** Default ceiling on a decompressed snapshot (gzip-bomb guard). */
export const DEFAULT_MAX_DB_BYTES = 16 * 1024 * 1024 * 1024;

function byteLimit(max: number, what: string): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
      seen += chunk.length;
      if (seen > max) {
        cb(new PayloadTooLargeError(`${what} exceeds the ${max}-byte limit`));
        return;
      }
      cb(null, chunk);
    },
  });
}

export class LocalDiskSnapshotStore implements SnapshotStore {
  private readonly maxDbBytes: number;
  private readonly materializing = new Map<string, Promise<string>>();

  constructor(private readonly rootDir: string, opts?: { maxDbBytes?: number }) {
    this.maxDbBytes = opts?.maxDbBytes ?? DEFAULT_MAX_DB_BYTES;
  }

  private key(repoId: string, version: string): string {
    if (!isValidRepoId(repoId)) throw new Error(`invalid repo id`);
    if (!VERSION_RE.test(version)) throw new Error(`invalid snapshot version`);
    return createHash('sha256').update(repoId).digest('hex').slice(0, 32);
  }

  private gzPath(repoId: string, version: string): string {
    return path.join(this.rootDir, 'snapshots', this.key(repoId, version), `${version}.db.gz`);
  }

  private dbPath(repoId: string, version: string): string {
    return path.join(this.rootDir, 'cache', this.key(repoId, version), `${version}.db`);
  }

  async put(repoId: string, version: string, gz: NodeJS.ReadableStream, maxBytes: number): Promise<{ sizeBytes: number }> {
    const dest = this.gzPath(repoId, version);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const part = `${dest}.${randomUUID()}.part`;
    try {
      await pipeline(gz, byteLimit(maxBytes, 'snapshot upload'), fs.createWriteStream(part));
      fs.renameSync(part, dest);
    } catch (err) {
      fs.rmSync(part, { force: true });
      throw err;
    }
    return { sizeBytes: fs.statSync(dest).size };
  }

  openGz(repoId: string, version: string): NodeJS.ReadableStream {
    return fs.createReadStream(this.gzPath(repoId, version));
  }

  materialize(repoId: string, version: string): Promise<string> {
    let dest: string;
    let src: string;
    try {
      dest = this.dbPath(repoId, version);
      src = this.gzPath(repoId, version);
    } catch (err) {
      return Promise.reject(err);
    }
    if (fs.existsSync(dest)) return Promise.resolve(dest);
    const inFlight = this.materializing.get(dest);
    if (inFlight) return inFlight;
    const p = (async () => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const part = `${dest}.${randomUUID()}.part`;
      try {
        await pipeline(
          fs.createReadStream(src),
          zlib.createGunzip(),
          byteLimit(this.maxDbBytes, 'decompressed snapshot'),
          fs.createWriteStream(part)
        );
        fs.renameSync(part, dest);
        if (!fs.existsSync(src)) {
          // delete() ran while we were decompressing: don't resurrect a cache copy.
          fs.rmSync(dest, { force: true });
          throw new Error('snapshot was deleted while being materialized');
        }
        return dest;
      } catch (err) {
        fs.rmSync(part, { force: true });
        throw err;
      } finally {
        this.materializing.delete(dest);
      }
    })();
    this.materializing.set(dest, p);
    return p;
  }

  async delete(repoId: string, version: string): Promise<void> {
    const dest = this.dbPath(repoId, version);
    fs.rmSync(this.gzPath(repoId, version), { force: true });
    // Let an in-flight materialize finish (it sees the .gz gone and cleans up), then sweep.
    await this.materializing.get(dest)?.catch(() => undefined);
    fs.rmSync(dest, { force: true });
  }

  async ping(): Promise<void> {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.accessSync(this.rootDir, fs.constants.W_OK);
  }
}
