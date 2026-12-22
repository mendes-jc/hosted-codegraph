// SPDX-License-Identifier: MIT
/**
 * HTTP client for a self-hosted cg-server.
 *  - Reads (GET, query POST) are retried once on a network error, a timeout or a 5xx.
 *  - Snapshot uploads (PUT) are never retried: the server's compare-and-set decides.
 *  - A 401 drops the cached access token and retries once with a fresh one.
 *  - Every read attempt is bounded by `timeoutMs`; snapshot transfers by `transferTimeoutMs`.
 * Tokens never appear in errors.
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { encodeWire, decodeWire } from './wire';
import type { ServerProfile } from './server-profile';
import { TokenProvider } from './oidc-client';
import type { PackedSnapshot } from './snapshot-pack';
import type { ServerRepoRow } from '../server/registry';
import type { RegistryRepoRow } from '../registry/registry-store';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 30 * 60_000;

export class ServerError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = 'ServerError';
  }
}

export class ServerUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServerUnreachableError';
  }
}

interface RequestOpts {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: string | (() => NonNullable<RequestInit["body"]>);
  retry: boolean;
  timeoutMs: number;
  /** Statuses returned to the caller instead of thrown (e.g. 304). */
  pass?: number[];
  /** Read the whole body inside the attempt, so a stalled body counts as a network failure (retried, then ServerUnreachableError). */
  readText?: boolean;
}

interface Answer {
  res: Response;
  /** The body, when the request asked for readText. */
  text: string;
}

/** Codes for error responses that carry no JSON body (proxies, load balancers). */
const STATUS_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'repo_not_found',
  409: 'version_conflict',
  413: 'payload_too_large',
  422: 'snapshot_invalid',
  503: 'unavailable',
};

function timeoutLike(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export class ServerClient {
  readonly label: string;
  private readonly timeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly p: ServerProfile,
    private readonly tokens: TokenProvider,
    opts: { timeoutMs?: number; transferTimeoutMs?: number; fetchImpl?: typeof fetch } = {}
  ) {
    this.label = p.url;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.transferTimeoutMs = opts.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private repoPath(repoId: string, suffix = ''): string {
    return `/v1/repos/${encodeURIComponent(repoId)}${suffix}`;
  }

  /** A network failure reaching the identity provider is an outage, named after the issuer. */
  private async accessToken(): Promise<string> {
    try {
      return await this.tokens.getAccessToken();
    } catch (err) {
      const e = err as Error;
      const network = (e instanceof TypeError && /fetch failed/i.test(e.message)) || e?.name === 'TimeoutError' || e?.name === 'AbortError';
      if (!network) throw err;
      throw new ServerUnreachableError(`identity provider ${this.p.issuer} is unreachable (${e.message})`);
    }
  }

  private async request(o: RequestOpts): Promise<Answer> {
    const attempts = o.retry ? 2 : 1;
    let reauthed = false;
    let lastNetworkError: unknown = null;
    for (let i = 0; i < attempts; i++) {
      const token = await this.accessToken();
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.p.url}${o.path}`, {
          method: o.method,
          headers: { authorization: `Bearer ${token}`, ...(o.headers ?? {}) },
          body: typeof o.body === 'function' ? o.body() : o.body,
          signal: AbortSignal.timeout(o.timeoutMs),
          // Required by Node's fetch for streamed request bodies.
          ...(typeof o.body === 'function' ? { duplex: 'half' } : {}),
        } as RequestInit);
      } catch (err) {
        lastNetworkError = err;
        continue;
      }
      if (res.status === 401 && !reauthed) {
        reauthed = true;
        await res.body?.cancel().catch(() => undefined);
        this.tokens.invalidate();
        i--; // a refreshed token does not use up the retry
        continue;
      }
      if (res.ok || o.pass?.includes(res.status)) {
        if (!o.readText) return { res, text: '' };
        try {
          return { res, text: await res.text() }; // still bounded by the attempt's signal
        } catch (err) {
          lastNetworkError = err;
          continue;
        }
      }
      if (res.status >= 500 && i + 1 < attempts) {
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      throw await this.toServerError(res);
    }
    const detail = timeoutLike(lastNetworkError)
      ? `no response within ${o.timeoutMs} ms`
      : `${(lastNetworkError as Error)?.message ?? 'network error'}; timeout ${o.timeoutMs} ms`;
    throw new ServerUnreachableError(`cannot reach cg-server at ${this.p.url} (${detail}, ${attempts} attempt${attempts > 1 ? 's' : ''})`);
  }

  private async toServerError(res: Response): Promise<ServerError> {
    let code = STATUS_CODES[res.status] ?? (res.status >= 500 ? 'internal' : 'bad_request');
    let message = `cg-server answered HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { code?: unknown; message?: unknown } };
      if (typeof body?.error?.code === 'string') code = body.error.code;
      if (typeof body?.error?.message === 'string') message = body.error.message;
    } catch {
      /* not JSON */
    }
    return new ServerError(code, res.status, message);
  }

  async listRepos(): Promise<RegistryRepoRow[]> {
    const { text } = await this.request({ method: 'GET', path: '/v1/repos', retry: true, timeoutMs: this.timeoutMs, readText: true });
    const { repos } = JSON.parse(text) as { repos: ServerRepoRow[] };
    return repos.map((r) => ({
      repo_id: r.repoId,
      git_remote: null,
      default_branch: null,
      graph_database: r.repoId,
      languages: r.languages ?? null,
      head_sha: r.headSha ?? null,
      extractor_version: r.extractorVersion ?? null,
      artifact_policy: 'optional',
      writer_epoch: 0,
      active_job_id: null,
      updated_at: String(r.updatedAt),
    }));
  }

  async getRepo(repoId: string): Promise<ServerRepoRow | null> {
    try {
      const { text } = await this.request({ method: 'GET', path: this.repoPath(repoId), retry: true, timeoutMs: this.timeoutMs, readText: true });
      return JSON.parse(text) as ServerRepoRow;
    } catch (err) {
      if (err instanceof ServerError && err.code === 'repo_not_found') return null;
      throw err;
    }
  }

  async query<T>(repoId: string, method: string, args: unknown[], projectNameTokens?: string[]): Promise<T> {
    const { text } = await this.request({
      method: 'POST',
      path: this.repoPath(repoId, '/query'),
      headers: { 'content-type': 'application/json' },
      body: encodeWire({ method, args, ...(projectNameTokens?.length ? { projectNameTokens } : {}) }),
      retry: true,
      timeoutMs: this.timeoutMs,
      readText: true,
    });
    return decodeWire<{ result: T }>(text).result;
  }

  async downloadSnapshot(repoId: string, destGz: string, ifNoneMatch?: string): Promise<{ version: string } | 'not-modified'> {
    const { res } = await this.request({
      method: 'GET',
      path: this.repoPath(repoId, '/snapshot'),
      headers: ifNoneMatch ? { 'if-none-match': `"${ifNoneMatch}"` } : {},
      retry: true,
      timeoutMs: this.transferTimeoutMs,
      pass: [304],
    });
    if (res.status === 304) return 'not-modified';
    const version = (res.headers.get('etag') ?? '').replace(/^W\//, '').replace(/"/g, '');
    if (!version || !res.body) throw new ServerError('internal', res.status, 'cg-server sent a snapshot without a version');
    fs.mkdirSync(path.dirname(destGz), { recursive: true });
    const tmp = `${destGz}.${randomUUID()}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body as import('stream/web').ReadableStream), fs.createWriteStream(tmp));
      fs.renameSync(tmp, destGz);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    return { version };
  }

  async uploadSnapshot(repoId: string, packed: PackedSnapshot, ifMatch: string | null): Promise<{ version: string }> {
    const { text } = await this.request({
      method: 'PUT',
      path: this.repoPath(repoId, '/snapshot'),
      headers: {
        'content-type': 'application/gzip',
        'content-length': String(packed.sizeBytes),
        ...(ifMatch ? { 'if-match': `"${ifMatch}"` } : { 'if-none-match': '*' }),
        ...(packed.headSha ? { 'x-cg-head-sha': packed.headSha } : {}),
        ...(packed.languages.length ? { 'x-cg-languages': packed.languages.join(',') } : {}),
        ...(packed.extractorVersion ? { 'x-cg-extractor-version': packed.extractorVersion } : {}),
      },
      body: () => Readable.toWeb(fs.createReadStream(packed.gzPath)) as unknown as NonNullable<RequestInit["body"]>,
      retry: false,
      timeoutMs: this.transferTimeoutMs,
      readText: true,
    });
    return JSON.parse(text) as { version: string };
  }
}

export function createServerClient(p: ServerProfile, env: NodeJS.ProcessEnv = process.env): ServerClient {
  const t = Number(env.SPANNERCG_SERVER_TIMEOUT_MS);
  return new ServerClient(p, new TokenProvider(p, { env }), { timeoutMs: Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT_MS });
}
