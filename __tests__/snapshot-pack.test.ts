// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { getCurrentVersion, CURRENT_SCHEMA_VERSION } from '../src/db/migrations';
import { getDatabasePath } from '../src/db';
import {
  packSnapshot,
  unpackSnapshot,
  readServerVersion,
  writeServerVersion,
} from '../src/remote/snapshot-pack';

const A = 'export function helper(): number { return 1; }\n';
const B = "import { helper } from './a';\nexport function main(): number { return helper(); }\n";

let dir: string;
let out: string;

async function indexFixture(): Promise<void> {
  fs.writeFileSync(path.join(dir, 'a.ts'), A);
  fs.writeFileSync(path.join(dir, 'b.ts'), B);
  const cg = await CodeGraph.init(dir, { index: true });
  cg.close();
}

function openUnpacked(gzPath: string) {
  const dbPath = path.join(out, 'unpacked.db');
  return unpackSnapshot(gzPath, dbPath).then(() => ({ dbPath, ...createDatabase(dbPath, { readOnly: true }) }));
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pack-'));
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pack-out-'));
  await indexFixture();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(out, { recursive: true, force: true });
});

describe('packSnapshot', () => {
  it('a pulled index (already carrying file_contents) repacks: fresh bodies with includeSource, none without', async () => {
    // Simulate a pull: the live index now has a stale file_contents table.
    const live = createDatabase(getDatabasePath(dir)).db;
    live.exec('CREATE TABLE file_contents (path TEXT PRIMARY KEY, content TEXT NOT NULL, content_hash TEXT NOT NULL)');
    live.prepare('INSERT INTO file_contents VALUES (?, ?, ?)').run('a.ts', 'stale body', 'x');
    live.close();

    const withSource = await packSnapshot(dir, { includeSource: true, outDir: out });
    let u = await openUnpacked(withSource.gzPath);
    try {
      const row = u.db.prepare("SELECT content FROM file_contents WHERE path = 'a.ts'").get() as { content: string };
      expect(row.content).toBe(A);
    } finally {
      u.db.close();
      fs.rmSync(u.dbPath, { force: true });
    }

    const withoutSource = await packSnapshot(dir, { includeSource: false, outDir: out });
    u = await openUnpacked(withoutSource.gzPath);
    try {
      const t = u.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_contents'").get();
      expect(t).toBeUndefined();
    } finally {
      u.db.close();
    }
  });

  it('packs a WAL-mode index into a single-file snapshot', async () => {
    const packed = await packSnapshot(dir, { includeSource: true, outDir: out });
    expect(fs.existsSync(packed.gzPath)).toBe(true);
    expect(packed.sizeBytes).toBe(fs.statSync(packed.gzPath).size);
    const { dbPath, db } = await openUnpacked(packed.gzPath);
    try {
      const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
      expect(mode).not.toBe('wal');
      expect(fs.existsSync(dbPath + '-wal')).toBe(false);
      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
      expect(packed.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it('adds file_contents with verified bodies', async () => {
    const packed = await packSnapshot(dir, { includeSource: true, outDir: out });
    const { db } = await openUnpacked(packed.gzPath);
    try {
      const rows = db.prepare('SELECT path, content FROM file_contents ORDER BY path').all() as Array<{ path: string; content: string }>;
      expect(rows).toEqual([
        { path: 'a.ts', content: A },
        { path: 'b.ts', content: B },
      ]);
    } finally {
      db.close();
    }
  });

  it('skips a body whose file changed after indexing', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), A + '// edited\n');
    const packed = await packSnapshot(dir, { includeSource: true, outDir: out });
    const { db } = await openUnpacked(packed.gzPath);
    try {
      const paths = (db.prepare('SELECT path FROM file_contents').all() as Array<{ path: string }>).map((r) => r.path);
      expect(paths).toEqual(['b.ts']);
    } finally {
      db.close();
    }
  });

  it('includeSource:false adds no file_contents table', async () => {
    const packed = await packSnapshot(dir, { includeSource: false, outDir: out });
    const { db } = await openUnpacked(packed.gzPath);
    try {
      const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='file_contents'").get();
      expect(t).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('languages and extractorVersion come from the index', async () => {
    const packed = await packSnapshot(dir, { includeSource: true, outDir: out });
    expect(packed.languages).toEqual(['typescript']);
    expect(typeof packed.extractorVersion).toBe('string');
    expect(packed.extractorVersion!.length).toBeGreaterThan(0);
    expect(packed.headSha).toBeNull(); // fixture is not a git repo
  });

  it('does not modify the live .spannercg/spannercg.db', async () => {
    const live = getDatabasePath(dir);
    const before = fs.statSync(live);
    await packSnapshot(dir, { includeSource: true, outDir: out });
    const after = fs.statSync(live);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);
  });
});

describe('readVerifiedSource (shared gate with the Spanner push)', () => {
  it('refuses a body reached through a symlink that escapes the project root', async () => {
    const { readVerifiedSource } = await import('../src/db/spanner-push');
    const { createHash } = await import('crypto');
    const outside = path.join(out, 'secret.ts');
    fs.writeFileSync(outside, 'export const secret = 1;\n');
    fs.symlinkSync(outside, path.join(dir, 'link.ts'));
    const hash = createHash('sha256').update('export const secret = 1;\n').digest('hex');
    expect(readVerifiedSource(dir, { path: 'link.ts', contentHash: hash } as never)).toBeNull();
    expect(readVerifiedSource(dir, { path: 'a.ts', contentHash: createHash('sha256').update(A).digest('hex') } as never)).toBe(A);
  });
});

describe('server-version marker', () => {
  it('reads null when absent and round-trips a written version', () => {
    expect(readServerVersion(dir)).toBeNull();
    writeServerVersion(dir, '0f8e1c2a-1111-4222-8333-444455556666');
    expect(readServerVersion(dir)).toBe('0f8e1c2a-1111-4222-8333-444455556666');
  });
});

describe('review fixes', () => {
  it('two concurrent unpacks to the same destination both succeed and leave a valid db', async () => {
    const packed = await packSnapshot(dir, { includeSource: true, outDir: out });
    const dest = path.join(out, 'same.db');
    await Promise.all([unpackSnapshot(packed.gzPath, dest), unpackSnapshot(packed.gzPath, dest)]);
    const { db } = createDatabase(dest, { readOnly: true });
    try {
      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    } finally {
      db.close();
    }
    expect(fs.readdirSync(out).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('waits for a writer holding an exclusive lock instead of failing with SQLITE_BUSY', async () => {
    const { spawn } = await import('child_process');
    const live = getDatabasePath(dir);
    // A separate process takes an EXCLUSIVE lock (locking_mode=EXCLUSIVE + a write), holds it 700ms, then exits.
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(live)});
      db.exec("PRAGMA locking_mode=EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE; INSERT OR REPLACE INTO project_metadata(key,value,updated_at) VALUES('lock-probe','1',0); COMMIT;");
      process.stdout.write('locked\\n');
      setTimeout(() => { db.close(); process.exit(0); }, 700);
    `;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise((r) => child.once('exit', r));
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    const packed = await packSnapshot(dir, { includeSource: false, outDir: out });
    expect(fs.existsSync(packed.gzPath)).toBe(true);
    await exited;
  }, 20_000);
});
