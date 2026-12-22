// SPDX-License-Identifier: MIT
/**
 * An engineer's long-lived MCP session attached to cg-server: it must follow
 * republishes, and server-side trouble must come back as guidance, not as an
 * "internal error, stop using spannercg" result.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as net from 'net';
import type { AddressInfo } from 'net';
import type * as http from 'http';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { createApp } from '../src/server/app';
import { MemoryServerRegistry } from '../src/server/registry';
import { LocalDiskSnapshotStore } from '../src/server/snapshot-store';
import { RepoPool } from '../src/server/repo-pool';
import { JwtVerifier, roleBasedPolicy } from '../src/server/auth';
import { ServerClient, ServerUnreachableError } from '../src/remote/server-client';
import { AuthRequiredError, TokenProvider } from '../src/remote/oidc-client';
import { AttachResolutionError } from '../src/db/attach-resolver';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';
import { packedFixture, FIXTURE_FILES } from './helpers/server-fixture';

let idp: OidcFixture;
let fx: Awaited<ReturnType<typeof packedFixture>>;
let fx2: Awaited<ReturnType<typeof packedFixture>>;
let tmp: string;
let server: http.Server;
let url: string;

type Mode = 'ok' | 'logged-out' | 'no-audience';
function clientWith(state: { mode: Mode }, roles = ['cg-admin']): ServerClient {
  const tokens = {
    getAccessToken: async () => {
      if (state.mode === 'logged-out') throw new AuthRequiredError(url, 'your session expired or was revoked');
      if (state.mode === 'no-audience') return idp.token({ aud: 'account', realm_access: { roles } });
      return idp.token({ realm_access: { roles } });
    },
    invalidate: () => undefined,
  } as unknown as TokenProvider;
  return new ServerClient({ url, issuer: idp.issuer, clientId: 'spannercg-cli' }, tokens, { timeoutMs: 300 });
}

function text(r: { content?: Array<{ text?: string }> }): string {
  return r.content?.[0]?.text ?? '';
}

beforeAll(async () => {
  idp = await startOidcFixture();
  fx = await packedFixture();
  fx2 = await packedFixture({
    ...FIXTURE_FILES,
    'd.ts': "import { helper } from './a';\nexport function addedLater(): number { return helper() + 4; }\n",
  });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-session-'));
  const snapshots = new LocalDiskSnapshotStore(path.join(tmp, 'snapshots'));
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
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await idp.close();
  fx.cleanup();
  fx2.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a long-lived session attached to cg-server', () => {
  it('a republish is visible on the next tool call (Review Focus 4, default-project path)', async () => {
    const state = { mode: 'ok' as Mode };
    const c = clientWith(state);
    await c.uploadSnapshot('acme/fresh', fx.packed, null);
    const cg = await CodeGraph.openAttachedToServer(c, 'acme/fresh', fx.dir);
    const h = new ToolHandler(cg);
    try {
      // Warm every memo the session keeps: callers reads helper's node + incoming edges.
      expect(text(await h.execute('spannercg_callers', { symbol: 'helper' }))).not.toContain('addedLater');
      const current = (await c.getRepo('acme/fresh'))!.currentVersion;
      await c.uploadSnapshot('acme/fresh', fx2.packed, current);
      expect(text(await h.execute('spannercg_callers', { symbol: 'helper' }))).toContain('addedLater');
    } finally {
      cg.close();
    }
  });

  it('an expired login mid-session is guidance to run spannercg login, not an internal error', async () => {
    const state = { mode: 'ok' as Mode };
    const c = clientWith(state);
    await c.uploadSnapshot('acme/auth', fx.packed, null);
    const cg = await CodeGraph.openAttachedToServer(c, 'acme/auth', fx.dir);
    const h = new ToolHandler(cg);
    try {
      state.mode = 'logged-out';
      const r = await h.execute('spannercg_search', { query: 'middle' });
      expect(r.isError).toBeFalsy();
      expect(text(r)).toContain('spannercg login');
      expect(text(r)).not.toContain('internal spannercg error');
    } finally {
      cg.close();
    }
  });

  it('a server outage mid-session is retry/fallback guidance naming the server, not an internal error', async () => {
    const c = clientWith({ mode: 'ok' });
    await c.uploadSnapshot('acme/outage', fx.packed, null);
    // Attach through a client whose server then goes away.
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise<void>((r) => dead.close(() => r()));
    const cg = await CodeGraph.openAttachedToServer(c, 'acme/outage', fx.dir);
    (c as unknown as { p: { url: string } }).p.url = deadUrl; // the server "goes down"
    const h = new ToolHandler(cg);
    try {
      const r = await h.execute('spannercg_search', { query: 'middle' });
      expect(r.isError).toBeFalsy();
      expect(text(r)).toContain(deadUrl);
      expect(text(r)).not.toContain('internal spannercg error');
    } finally {
      cg.close();
    }
  });

  it('a repo dropped by an admin mid-session is guidance, not an internal error', async () => {
    const c = clientWith({ mode: 'ok' });
    await c.uploadSnapshot('acme/dropped', fx.packed, null);
    const cg = await CodeGraph.openAttachedToServer(c, 'acme/dropped', fx.dir);
    const h = new ToolHandler(cg);
    try {
      const res = await fetch(`${url}/v1/repos/${encodeURIComponent('acme/dropped')}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${idp.token({ realm_access: { roles: ['cg-admin'] } })}` },
      });
      expect(res.status).toBe(204);
      const r = await h.execute('spannercg_search', { query: 'middle' });
      expect(r.isError).toBeFalsy();
      expect(text(r)).toContain('acme/dropped');
    } finally {
      cg.close();
    }
  });

  it('a token without the spannercg audience is reported as a Keycloak configuration problem, not "log in again"', async () => {
    const ok = clientWith({ mode: 'ok' });
    await ok.uploadSnapshot('acme/aud', fx.packed, null);
    const err = await CodeGraph.openAttachedToServer(clientWith({ mode: 'no-audience' }), 'acme/aud', fx.dir).catch((e) => e);
    expect(err).toBeInstanceOf(AttachResolutionError);
    expect(err.message).toMatch(/audience mapper/);
    expect(err.message).not.toContain('spannercg login');
  });

  it('an unreachable identity provider is ServerUnreachableError naming the issuer', async () => {
    const gone = net.createServer();
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
    const issuer = `http://127.0.0.1:${(gone.address() as AddressInfo).port}/realms/x`;
    await new Promise<void>((r) => gone.close(() => r()));
    const p = { url, issuer, clientId: 'spannercg-ci', clientSecret: 's' };
    const c = new ServerClient(p, new TokenProvider(p, { env: { XDG_CONFIG_HOME: tmp } }), { timeoutMs: 300 });
    const err = await c.query('acme/fresh', 'getStats', []).catch((e) => e);
    expect(err).toBeInstanceOf(ServerUnreachableError);
    expect(err.message).toContain(issuer);
  });
});
