// SPDX-License-Identifier: MIT
/** Shared fixtures for the self-hosted server tests: index a tiny TS project and pack it. */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../../src';
import { packSnapshot, type PackedSnapshot } from '../../src/remote/snapshot-pack';

export const FIXTURE_FILES: Record<string, string> = {
  'a.ts': 'export function helper(): number { return 1; }\n',
  'b.ts': "import { helper } from './a';\nexport function middle(): number { return helper() + 1; }\n",
  'c.ts': "import { middle } from './b';\nexport function main(): number { return middle() * 2; }\n",
};

export interface IndexedFixture {
  dir: string;
  cleanup(): void;
}

/** Write `files` into a fresh temp dir and index it (CodeGraph closed afterwards). */
export async function indexedFixture(files: Record<string, string> = FIXTURE_FILES): Promise<IndexedFixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-srv-fx-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const cg = await CodeGraph.init(dir, { index: true });
  cg.close();
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Index `files` and pack the result; returns the packed snapshot and a cleanup. */
export async function packedFixture(
  files: Record<string, string> = FIXTURE_FILES
): Promise<{ dir: string; packed: PackedSnapshot; cleanup(): void }> {
  const fx = await indexedFixture(files);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-srv-pack-'));
  const packed = await packSnapshot(fx.dir, { includeSource: true, outDir });
  return {
    dir: fx.dir,
    packed,
    cleanup: () => {
      fx.cleanup();
      fs.rmSync(outDir, { recursive: true, force: true });
    },
  };
}
