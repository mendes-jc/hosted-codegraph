// SPDX-License-Identifier: MIT
/** CI-style publish/pull between two clones of one repo through an in-process cg-server. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import CodeGraph from '../src/index';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { ServerClient } from '../src/remote/server-client';
import type { TokenProvider } from '../src/remote/oidc-client';
import { runPublish, runPull } from '../src/remote/cli-commands';
import { readServerVersion } from '../src/remote/snapshot-pack';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { FIXTURE_FILES } from './helpers/server-fixture';

const REPO = 'acme/e2e';
let idp: OidcFixture;
let tmp: string;
let server: http.Server;
let client: ServerClient;

function checkout(name: string, withRepoId = true): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(FIXTURE_FILES)) fs.writeFileSync(path.join(dir, rel), text);
  if (withRepoId) fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
  return dir;
}

async function indexed(dir: string): Promise<void> {
  const cg = await CodeGraph.init(dir, { index: true });
  cg.close();
}

async function syncChanges(dir: string): Promise<number> {
  const cg = await CodeGraph.open(dir);
  try {
    const r = await cg.sync();
    return r.filesAdded + r.filesModified + r.filesRemoved;
  } finally {
    cg.close();
  }
}

beforeAll(async () => {
  idp = await startOidcFixture();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-e2e-'));
  const snapshots = new LocalDiskSnapshotStore(path.join(tmp, 'server-snapshots'));
  server = createApp({
    registry: new MemoryServerRegistry(),
    snapshots,
    pool: new RepoPool(snapshots, 4, 0),
    verifier: new JwtVerifier({ issuer: idp.issuer, audience: TEST_AUDIENCE }),
    policy: roleBasedPolicy,
    maxSnapshotBytes: 64 * 1024 * 1024,
    metricsPublic: false,
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tokens = {
    getAccessToken: async () => idp.token({ realm_access: { roles: ['cg-publisher'] } }),
    invalidate: () => undefined,
  } as unknown as TokenProvider;
  client = new ServerClient({ url, issuer: idp.issuer, clientId: 'spannercg-ci' }, tokens);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await idp.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('spannercg publish / pull', () => {
  it('two clones publish and pull through the server; stale publishes get the pull-sync-publish guidance', async () => {
    const a = checkout('clone-a');
    await indexed(a);
    const v1 = (await runPublish(a, { includeSource: true }, client)).version;
    expect(readServerVersion(a)).toBe(v1);

    const b = checkout('clone-b');
    expect(await runPull(b, { force: false }, client)).toBe('updated');
    expect(readServerVersion(b)).toBe(v1);
    expect(await syncChanges(b)).toBe(0); // the pulled graph matches the checkout

    fs.writeFileSync(path.join(b, 'b.ts'), "import { helper } from './a';\nexport function middle(): number { return helper() + 2; }\n");
    expect(await syncChanges(b)).toBe(1);
    const v2 = (await runPublish(b, { includeSource: true }, client)).version; // republish of a pulled graph
    expect(v2).not.toBe(v1);

    await expect(runPublish(a, { includeSource: true }, client)).rejects.toThrow(
      `The server has a newer snapshot of ${REPO}. Run: spannercg pull && spannercg sync && spannercg publish`
    );
    expect(await runPull(a, { force: false }, client)).toBe('updated');
    expect(readServerVersion(a)).toBe(v2);
    expect(await runPull(a, { force: false }, client)).toBe('not-modified');
  });

  it('pull refuses to replace a local index that was not pulled from the server, unless forced', async () => {
    const c = checkout('clone-c');
    await indexed(c);
    await expect(runPull(c, { force: false }, client)).rejects.toThrow(/--force/);
    expect(await runPull(c, { force: true }, client)).toBe('updated');
  });

  it('pull refuses while another process holds the index lock', async () => {
    const d = checkout('clone-d');
    fs.mkdirSync(path.join(d, '.spannercg'), { recursive: true });
    fs.writeFileSync(path.join(d, '.spannercg', 'spannercg.lock'), String(process.pid)); // a live process
    await expect(runPull(d, { force: false }, client)).rejects.toThrow(/locked/);
  });

  it('publish without a committed repoId explains what to commit', async () => {
    const e = checkout('clone-e', false);
    await indexed(e);
    await expect(runPublish(e, { includeSource: true }, client)).rejects.toThrow(/commit a repoId in spannercg\.json/);
  });
});
