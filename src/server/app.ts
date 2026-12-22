// SPDX-License-Identifier: MIT
/**
 * cg-server HTTP API (node:http, no framework).
 *
 *   GET    /healthz                       public
 *   GET    /metrics                       cg-admin (or public when metricsPublic)
 *   GET    /v1/repos                      reader
 *   GET    /v1/repos/:id                  reader
 *   DELETE /v1/repos/:id                  admin
 *   POST   /v1/repos/:id/query            reader   wire-encoded {method,args,projectNameTokens?} → {result}
 *   GET    /v1/repos/:id/snapshot         publisher  gzip, ETag "<version>", If-None-Match → 304
 *   PUT    /v1/repos/:id/snapshot         publisher  If-Match "<v>" | If-None-Match * ; gzip body
 *
 * `:id` is ONE url-encoded path segment (repo ids contain "/").
 */

import * as http from 'http';
import { promises as fsp } from 'fs';
import { randomUUID } from 'crypto';
import { PassThrough } from 'stream';
import { pipeline } from 'stream/promises';
import { encodeWire, decodeWire } from '../remote/wire';
import { AuthError, AuthUnavailableError, type JwtVerifier, type Principal, type RepoAccessPolicy } from './auth';
import { dispatchQuery, MethodNotAllowedError } from './dispatch';
import { ServerHttpError, sendError, sendJson } from './errors';
import { Metrics } from './metrics';
import { isValidRepoId } from './repo-id';
import type { ServerRegistry } from './registry';
import type { RepoPool } from './repo-pool';
import { PayloadTooLargeError, type SnapshotStore } from './snapshot-store';
import { validateSnapshotOffThread, SnapshotInvalidError } from './validate-snapshot';

export interface AppDeps {
  registry: ServerRegistry;
  snapshots: SnapshotStore;
  pool: RepoPool;
  verifier: JwtVerifier;
  policy: RepoAccessPolicy;
  maxSnapshotBytes: number;
  metricsPublic: boolean;
  log: (rec: Record<string, unknown>) => void;
}

/** Query request bodies are small (method + args); anything larger is abuse. */
export const MAX_QUERY_BODY_BYTES = 1024 * 1024;
/** After refusing a request, read at most this much more of its body before dropping the connection. */
const ABANDON_DRAIN_BYTES = 16 * 1024 * 1024;
const ABANDON_DRAIN_MS = 2000;
/** Keep the current and the previous snapshot of each repo. */
const KEEP_VERSIONS = 2;

type Route =
  | 'healthz' | 'metrics' | 'list' | 'repo_get' | 'repo_delete'
  | 'query' | 'snapshot_get' | 'snapshot_put' | 'unknown';

interface Ctx {
  route: Route;
  repo?: string;
  sub?: string;
}

function parseRoute(method: string, pathname: string): { route: Route; rawRepo?: string } {
  if (pathname === '/healthz' && method === 'GET') return { route: 'healthz' };
  if (pathname === '/metrics' && method === 'GET') return { route: 'metrics' };
  if (pathname === '/v1/repos' && method === 'GET') return { route: 'list' };
  const m = /^\/v1\/repos\/([^/]+)(?:\/(query|snapshot))?$/.exec(pathname);
  if (!m) return { route: 'unknown' };
  const rawRepo = m[1]!;
  const sub = m[2];
  if (!sub && method === 'GET') return { route: 'repo_get', rawRepo };
  if (!sub && method === 'DELETE') return { route: 'repo_delete', rawRepo };
  if (sub === 'query' && method === 'POST') return { route: 'query', rawRepo };
  if (sub === 'snapshot' && method === 'GET') return { route: 'snapshot_get', rawRepo };
  if (sub === 'snapshot' && method === 'PUT') return { route: 'snapshot_put', rawRepo };
  return { route: 'unknown' };
}

function decodeRepo(raw: string): string {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new ServerHttpError('bad_request', 'malformed repo id encoding');
  }
  if (!isValidRepoId(id)) throw new ServerHttpError('bad_request', 'invalid repo id');
  return id;
}

/** `"v"`, `W/"v"` or bare `v` → v. */
function etagValue(h: string): string {
  return h.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
}

/** Read a small body; reject with 413 the moment it passes `max` (the caller's
 *  error path then answers and abandons the rest of the body). */
function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        req.off('data', onData);
        reject(new ServerHttpError('payload_too_large', `request body exceeds ${max} bytes`));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.once('error', reject);
  });
}

/** A request we have answered without reading its whole body: drain a bounded amount
 *  (so the client can read our response), then drop the connection. */
function abandonBody(req: http.IncomingMessage): void {
  if (req.complete) return;
  let drained = 0;
  const drop = () => req.socket?.destroy();
  req.on('data', (c: Buffer) => {
    drained += c.length;
    if (drained > ABANDON_DRAIN_BYTES) drop();
  });
  setTimeout(drop, ABANDON_DRAIN_MS).unref();
  req.resume();
}

export function createApp(deps: AppDeps): http.Server {
  const metrics = new Metrics();
  const { registry, snapshots, pool, verifier, policy } = deps;

  async function authenticate(req: http.IncomingMessage, ctx: Ctx): Promise<Principal> {
    const h = req.headers.authorization;
    if (!h || !/^Bearer\s+\S+$/i.test(h)) throw new ServerHttpError('unauthorized', 'missing bearer token');
    try {
      const p = await verifier.verify(h.replace(/^Bearer\s+/i, ''));
      ctx.sub = p.sub;
      return p;
    } catch (err) {
      if (err instanceof AuthUnavailableError) throw new ServerHttpError('unavailable', err.message);
      if (err instanceof AuthError) throw new ServerHttpError('unauthorized', err.message);
      throw err;
    }
  }

  async function currentVersion(repoId: string): Promise<string> {
    const row = await registry.getRepo(repoId);
    if (!row) throw new ServerHttpError('repo_not_found', `repo "${repoId}" is not indexed on this server`);
    return row.currentVersion;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): Promise<void> {
    // Raw path, deliberately NOT normalized by URL(): dot segments like %2e%2e must reach
    // repo-id validation (and be rejected there), not be resolved away into another route.
    const pathname = (req.url ?? '/').split('?')[0]!;
    const { route, rawRepo } = parseRoute(req.method ?? 'GET', pathname);
    ctx.route = route;

    if (route === 'healthz') {
      const failing: string[] = [];
      await registry.ping().catch(() => failing.push('registry'));
      await snapshots.ping().catch(() => failing.push('snapshots'));
      if (failing.length) sendJson(res, 503, { ok: false, failing });
      else sendJson(res, 200, { ok: true });
      return;
    }
    if (route === 'unknown') throw new ServerHttpError('not_found', 'no such route');
    if (route === 'metrics' && deps.metricsPublic) {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      res.end(metrics.render(pool.size()));
      return;
    }

    const repo = rawRepo !== undefined ? decodeRepo(rawRepo) : undefined;
    ctx.repo = repo;
    const principal = await authenticate(req, ctx);
    const need = (ok: boolean) => {
      if (!ok) throw new ServerHttpError('forbidden', 'your account lacks the role for this operation');
    };

    switch (route) {
      case 'metrics': {
        need(policy.canAdmin(principal));
        const text = metrics.render(pool.size());
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        res.end(text);
        return;
      }
      case 'list': {
        need(principal.roles.has('cg-reader'));
        const repos = (await registry.listRepos()).filter((r) => policy.canRead(principal, r.repoId));
        sendJson(res, 200, { repos });
        return;
      }
      case 'repo_get': {
        need(policy.canRead(principal, repo!));
        const row = await registry.getRepo(repo!);
        if (!row) throw new ServerHttpError('repo_not_found', `repo "${repo}" is not indexed on this server`);
        sendJson(res, 200, row);
        return;
      }
      case 'repo_delete': {
        need(policy.canAdmin(principal));
        const versions = await registry.dropRepo(repo!);
        for (const v of versions) await snapshots.delete(repo!, v);
        pool.evict(repo!);
        res.writeHead(204);
        res.end();
        return;
      }
      case 'query': {
        need(policy.canRead(principal, repo!));
        const text = await readBody(req, MAX_QUERY_BODY_BYTES);
        let body: { method?: unknown; args?: unknown; projectNameTokens?: unknown };
        try {
          body = decodeWire(text);
        } catch {
          throw new ServerHttpError('bad_request', 'query body is not valid JSON');
        }
        if (!body || typeof body !== 'object' || typeof body.method !== 'string') {
          throw new ServerHttpError('bad_request', 'query body must be {method, args}');
        }
        const version = await currentVersion(repo!);
        const handle = await pool.get(repo!, version);
        const t0 = process.hrtime.bigint();
        let result: unknown;
        try {
          result = await dispatchQuery(
            handle,
            body.method,
            Array.isArray(body.args) ? body.args : [],
            Array.isArray(body.projectNameTokens) ? (body.projectNameTokens as string[]) : undefined
          );
        } catch (err) {
          if (err instanceof MethodNotAllowedError) throw new ServerHttpError('method_not_allowed', err.message);
          throw new ServerHttpError('bad_request', `query failed: ${String((err as Error).message).slice(0, 200)}`);
        } finally {
          metrics.query(Number(process.hrtime.bigint() - t0) / 1e9);
        }
        const out = encodeWire({ result });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
        res.end(out);
        return;
      }
      case 'snapshot_get': {
        need(policy.canPublish(principal, repo!));
        const version = await currentVersion(repo!);
        const inm = req.headers['if-none-match'];
        if (inm && inm.split(',').map(etagValue).includes(version)) {
          res.writeHead(304, { etag: `"${version}"` });
          res.end();
          return;
        }
        const stream = snapshots.openGz(repo!, version) as NodeJS.ReadableStream & NodeJS.EventEmitter;
        // Wait until the file is open before committing to a 200 (a missing file → 404, not a broken body).
        await new Promise<void>((resolve, reject) => {
          stream.once('error', reject);
          stream.once('ready', () => resolve());
          stream.once('readable', () => resolve());
        }).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') throw new ServerHttpError('repo_not_found', 'snapshot file is missing');
          throw err;
        });
        res.writeHead(200, { 'content-type': 'application/gzip', etag: `"${version}"` });
        // pipeline (not pipe) destroys the file stream when the client disconnects.
        await pipeline(stream as NodeJS.ReadableStream, res).catch(() => undefined);
        return;
      }
      case 'snapshot_put': {
        need(policy.canPublish(principal, repo!));
        const ifMatch = req.headers['if-match'];
        const ifNoneMatch = req.headers['if-none-match'];
        let expected: string | null;
        if (typeof ifMatch === 'string' && ifMatch.trim()) expected = etagValue(ifMatch);
        else if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === '*') expected = null;
        else throw new ServerHttpError('bad_request', 'PUT requires If-Match: "<version>" or If-None-Match: *');

        // Cheap early check so a stale publisher doesn't upload a whole snapshot for nothing.
        const cur = (await registry.getRepo(repo!))?.currentVersion ?? null;
        if (cur !== expected) {
          metrics.publish('conflict');
          throw new ServerHttpError('version_conflict', `the server's current version is ${cur ?? 'none'}; pull, sync and publish again`);
        }

        const version = randomUUID();
        // Upload through a PassThrough: if the store aborts (size cap), pipeline destroys the
        // PassThrough, not the request — the client still gets a clean 413.
        const body = new PassThrough();
        req.pipe(body);
        // pipe() does not forward an abort: without this a cancelled upload never settles.
        const onClose = () => {
          if (!req.complete) body.destroy(new Error('client aborted the upload'));
        };
        req.once('close', onClose);
        try {
          await snapshots.put(repo!, version, body, deps.maxSnapshotBytes);
        } catch (err) {
          req.unpipe(body);
          await snapshots.delete(repo!, version).catch(() => undefined);
          if (req.destroyed && !req.complete) throw new ServerHttpError('bad_request', 'client aborted the upload');
          if (err instanceof PayloadTooLargeError) {
            metrics.publish('too_large');
            throw new ServerHttpError('payload_too_large', err.message);
          }
          throw err;
        }
        let schemaVersion: number;
        let sizeBytes: number;
        try {
          const dbPath = await snapshots.materialize(repo!, version);
          schemaVersion = (await validateSnapshotOffThread(dbPath)).schemaVersion; // full integrity check, once, off-thread
          sizeBytes = (await fsp.stat(dbPath)).size;
        } catch (err) {
          await snapshots.delete(repo!, version).catch(() => undefined);
          if (err instanceof SnapshotInvalidError || err instanceof PayloadTooLargeError || (err as NodeJS.ErrnoException).code === 'Z_DATA_ERROR' || (err as NodeJS.ErrnoException).code === 'Z_BUF_ERROR') {
            metrics.publish('invalid');
            throw new ServerHttpError('snapshot_invalid', (err as Error).message);
          }
          throw err;
        }
        const headSha = typeof req.headers['x-cg-head-sha'] === 'string' && /^[0-9a-f]{40,64}$/.test(req.headers['x-cg-head-sha'])
          ? req.headers['x-cg-head-sha'] : null;
        const languages = typeof req.headers['x-cg-languages'] === 'string'
          ? req.headers['x-cg-languages'].split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9+#._-]{1,32}$/i.test(s)).slice(0, 64)
          : [];
        const ev = req.headers['x-cg-extractor-version'];
        const extractorVersion = typeof ev === 'string' && ev.length <= 64 ? ev : null;

        let moved: Awaited<ReturnType<ServerRegistry['advance']>>;
        try {
          moved = await registry.advance(repo!, expected, { version, headSha, languages, extractorVersion, schemaVersion, sizeBytes });
        } catch (err) {
          await snapshots.delete(repo!, version).catch(() => undefined);
          metrics.publish('error');
          throw err;
        }
        if (moved === 'conflict') {
          await snapshots.delete(repo!, version).catch(() => undefined);
          metrics.publish('conflict');
          throw new ServerHttpError('version_conflict', 'another publish landed first; pull, sync and publish again');
        }
        // GC: keep the newest KEEP_VERSIONS. Delete the file first so a failure never orphans it.
        // Best effort: the publish has landed; a GC failure is logged and retried by the next publish.
        try {
          const stale = (await registry.listVersions(repo!)).slice(KEEP_VERSIONS);
          for (const v of stale) await snapshots.delete(repo!, v);
          await registry.forgetVersions(repo!, stale);
        } catch (err) {
          deps.log({ level: 'warn', route: ctx.route, repo, msg: 'snapshot GC failed', error: String((err as Error)?.message ?? err).slice(0, 500) });
        }
        metrics.publish('ok');
        sendJson(res, 201, { version }, { etag: `"${version}"` });
        return;
      }
    }
  }

  const server = http.createServer({ requestTimeout: 0, headersTimeout: 30_000 }, (req, res) => {
    const t0 = Date.now();
    const ctx: Ctx = { route: 'unknown' };
    // 'close' (not 'finish') so aborted and destroyed responses are logged too.
    res.once('close', () => {
      metrics.request(ctx.route, res.statusCode);
      deps.log({ method: req.method, route: ctx.route, repo: ctx.repo, status: res.statusCode, ms: Date.now() - t0, sub: ctx.sub });
    });
    handle(req, res, ctx).catch((err) => {
      if (err instanceof ServerHttpError) {
        sendError(res, err);
        abandonBody(req);
        return;
      }
      deps.log({ level: 'error', route: ctx.route, repo: ctx.repo, error: String((err as Error)?.message ?? err).slice(0, 500) });
      sendError(res, new ServerHttpError('internal', 'internal server error'));
    });
  });
  // Uploads of large snapshots can legitimately take longer than Node's 5-minute
  // request timeout; an idle socket (no bytes for 2 minutes) is still dropped.
  server.setTimeout(120_000);
  return server;
}
