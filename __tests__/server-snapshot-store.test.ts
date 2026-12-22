// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as zlib from 'zlib';
import { Readable } from 'stream';
import { isValidRepoId } from '../src/server/repo-id';
import { LocalDiskSnapshotStore, PayloadTooLargeError } from '../src/server/snapshot-store';

const V1 = '0f8e1c2a-1111-4222-8333-444455556666';
const V2 = '1a2b3c4d-5555-4666-8777-888899990000';

let parent: string;
let root: string;

function gzStream(bytes: Buffer): NodeJS.ReadableStream {
  return Readable.from([zlib.gzipSync(bytes)]);
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) out.push(...walk(p));
  }
  return out;
}

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-snapstore-'));
  root = path.join(parent, 'root');
});

afterEach(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

describe('isValidRepoId', () => {
  it('accepts owner/name style ids', () => {
    for (const id of ['acme/payments-service', 'a.b_c-d', 'group/sub/repo', 'x']) expect(isValidRepoId(id)).toBe(true);
  });
  it('rejects traversal, empty segments, backslashes and over-long ids', () => {
    for (const id of ['../x', 'a//b', './a', 'a/..', '', 'a'.repeat(129), 'a\\b', '/a', 'a/', '..', 'a b', 'a%2Fb']) {
      expect(isValidRepoId(id), id).toBe(false);
    }
    expect(isValidRepoId('a'.repeat(128))).toBe(true);
  });
});

describe('LocalDiskSnapshotStore', () => {
  it('put then materialize yields the original db bytes', async () => {
    const store = new LocalDiskSnapshotStore(root);
    const bytes = Buffer.from('SQLite format 3\0' + 'x'.repeat(5000));
    const { sizeBytes } = await store.put('acme/x', V1, gzStream(bytes), 1 << 20);
    expect(sizeBytes).toBe(zlib.gzipSync(bytes).length);
    const dbPath = await store.materialize('acme/x', V1);
    expect(fs.readFileSync(dbPath).equals(bytes)).toBe(true);
    // idempotent
    expect(await store.materialize('acme/x', V1)).toBe(dbPath);
  });

  it('openGz streams the stored compressed bytes', async () => {
    const store = new LocalDiskSnapshotStore(root);
    const bytes = Buffer.from('hello snapshot');
    await store.put('acme/x', V1, gzStream(bytes), 1 << 20);
    const chunks: Buffer[] = [];
    for await (const c of store.openGz('acme/x', V1)) chunks.push(c as Buffer);
    expect(zlib.gunzipSync(Buffer.concat(chunks)).toString()).toBe('hello snapshot');
  });

  it('put aborts over maxBytes and leaves no file', async () => {
    const store = new LocalDiskSnapshotStore(root);
    const big = Buffer.from(require('crypto').randomBytes(64 * 1024)); // incompressible
    await expect(store.put('acme/x', V1, gzStream(big), 1024)).rejects.toBeInstanceOf(PayloadTooLargeError);
    const files = fs.existsSync(root) ? walk(root).filter((p) => fs.statSync(p).isFile()) : [];
    expect(files).toEqual([]);
  });

  it('materialize refuses a decompression bomb over maxDbBytes and leaves no cache file', async () => {
    const store = new LocalDiskSnapshotStore(root, { maxDbBytes: 64 * 1024 });
    await store.put('acme/x', V1, gzStream(Buffer.alloc(1024 * 1024)), 1 << 20); // 1 MiB of zeros → tiny gz
    await expect(store.materialize('acme/x', V1)).rejects.toBeInstanceOf(PayloadTooLargeError);
    const cacheFiles = walk(root).filter((p) => p.includes(`${path.sep}cache${path.sep}`) && fs.statSync(p).isFile());
    expect(cacheFiles).toEqual([]);
  });

  it('rejects a non-UUID version before touching disk', async () => {
    const store = new LocalDiskSnapshotStore(root);
    await expect(store.put('acme/x', '../../etc', gzStream(Buffer.from('x')), 1024)).rejects.toThrow(/version/);
    await expect(store.materialize('acme/x', 'nope')).rejects.toThrow(/version/);
    expect(() => store.openGz('acme/x', 'nope')).toThrow(/version/);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('rejects an invalid repo id before touching disk', async () => {
    const store = new LocalDiskSnapshotStore(root);
    await expect(store.put('../evil', V1, gzStream(Buffer.from('x')), 1024)).rejects.toThrow(/repo id/);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('all writes stay under rootDir', async () => {
    const store = new LocalDiskSnapshotStore(root);
    await store.put('acme/x', V1, gzStream(Buffer.from('a')), 1024);
    await store.put('acme/x', V2, gzStream(Buffer.from('b')), 1024);
    await store.materialize('acme/x', V2);
    await store.delete('acme/x', V1);
    for (const p of walk(parent)) expect(p.startsWith(root)).toBe(true);
  });

  it('delete removes gz and cache', async () => {
    const store = new LocalDiskSnapshotStore(root);
    await store.put('acme/x', V1, gzStream(Buffer.from('a')), 1024);
    await store.materialize('acme/x', V1);
    await store.delete('acme/x', V1);
    expect(walk(root).filter((p) => fs.statSync(p).isFile())).toEqual([]);
    await store.delete('acme/x', V1); // idempotent
  });

  it('ping succeeds on a writable root', async () => {
    await new LocalDiskSnapshotStore(root).ping();
  });
});

describe('LocalDiskSnapshotStore review fixes', () => {
  it('delete() during an in-flight materialize leaves no orphan cache file', async () => {
    const store = new LocalDiskSnapshotStore(root);
    // ~32 MiB of pseudo-random-ish but compressible data so decompression takes a few ticks.
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 31) & 0xff;
    await store.put('acme/x', V1, gzStream(Buffer.concat(Array(32).fill(chunk))), 1 << 30);
    const m = store.materialize('acme/x', V1).catch((e) => e);
    await new Promise((r) => setImmediate(r));
    await store.delete('acme/x', V1);
    await m;
    const files = walk(root).filter((p) => fs.statSync(p).isFile());
    expect(files).toEqual([]);
  });
});
