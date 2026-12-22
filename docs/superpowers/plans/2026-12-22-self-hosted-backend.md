# Self-hosted Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve SpannerCG's shared code graph from a self-hosted `cg-server`: per-repo SQLite snapshots, a Postgres registry and Keycloak auth. Engineers' agents attach over HTTPS with no Google Cloud.

**Architecture:** CI builds the local SQLite graph as it does today, then `spannercg publish` uploads a gzip snapshot. `cg-server` validates it, moves a compare-and-set version pointer in Postgres, and answers reads by dispatching allowlisted `GraphStore` calls to the existing `SqliteStore` / `QueryBuilder` over the read-only snapshot. Clients reach it through a new `HttpStore`, wrapped in the existing `BatchingStore`, wired into `CodeGraph`'s attach mode and `RepoRouter`.

**Tech Stack:** TypeScript and Node (`node:http`, `node:crypto`, `node:zlib`, `node:sqlite`, global `fetch`), `pg` (the only new runtime dependency), vitest, Docker Compose, Keycloak (OIDC).

**Spec:** `docs/superpowers/specs/2026-12-22-self-hosted-backend-design.md`

## Global Constraints

- Node engines unchanged: `^22.16.0 || >=24.0.0`.
- The only new runtime dependency is `pg` (plus `@types/pg` as a dev dependency). JWT, OIDC, HTTP and gzip use Node built-ins.
- Server env vars: `CG_DATABASE_URL`, `CG_SNAPSHOT_DIR`, `CG_OIDC_ISSUER`, `CG_OIDC_AUDIENCE`, `CG_POOL_SIZE` (default 16), `CG_LISTEN` (default `0.0.0.0:7400`), `CG_MAX_SNAPSHOT_BYTES` (default 1073741824), `CG_METRICS_PUBLIC` (default `false`).
- Client env vars: `SPANNERCG_SERVER_URL`, `SPANNERCG_OIDC_ISSUER`, `SPANNERCG_OIDC_CLIENT_ID`, `SPANNERCG_OIDC_CLIENT_SECRET` (CI only; never written to disk), `SPANNERCG_SERVER_TIMEOUT_MS` (default 15000).
- Roles: `cg-reader` ⊂ `cg-publisher` ⊂ `cg-admin` (admin implies publisher implies reader). They are read from `realm_access.roles` and `resource_access[<CG_OIDC_AUDIENCE>].roles`.
- Error codes and HTTP status codes: `unauthorized` 401, `forbidden` 403, `repo_not_found` 404, `version_conflict` 409, `payload_too_large` 413, `snapshot_invalid` 422, `method_not_allowed` 400, `bad_request` 400, `internal` 500. The response body is always `{ "error": { "code", "message" } }`.
- Repo id: `^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$`, at most 128 characters, no `.` or `..` segment. It travels as one `encodeURIComponent` path segment.
- Tokens, `Authorization` headers and client secrets never appear in logs, errors or files other than `credentials.json` (mode 0600).
- Spanner and Omni behaviour is unchanged. The full existing `npm test` suite must still pass at every commit.
- New files start with `// SPDX-License-Identifier: MIT`.
- Tests live in `__tests__/*.test.ts` and use vitest. The Postgres tests skip when `CG_TEST_DATABASE_URL` is unset.

## Review Focus

1. **Keycloak token with the default `aud: "account"`** (no audience mapper configured). The server must reject it with a message that names the expected audience and the missing mapper, not a bare 401. Covered in Task 6.
2. **Server unreachable or hung during an explore.** The client must fail within `SPANNERCG_SERVER_TIMEOUT_MS` with one retry and a message naming the server URL, never hang the agent. Covered in Task 9.
3. **Expired or revoked refresh token.** The client should say "run `spannercg login`", not surface a raw OIDC 400. Covered in Task 8.
4. **Repo republished while an engineer's MCP session is open.** The next query must answer from the new version, with no stale pooled handle and no stale router handle. Covered in Tasks 4 and 11.
5. **Hostile or odd repo ids** (`../x`, `a//b`, `%2e%2e`, 200 characters) in URLs, plus snapshot uploads over the size cap. These must return 400 or 413 and never touch the filesystem outside `CG_SNAPSHOT_DIR`. Covered in Tasks 3 and 7.

---

### Task 0: Baseline

- [ ] **Step 1:** `npm ci && npm run build` succeeds.
- [ ] **Step 2:** `npx vitest run __tests__/node-sqlite-backend.test.ts __tests__/explore-blast-radius.test.ts`: PASS. Record the full `npm test` pass/skip counts in the PR description as the baseline.

---

### Task 1: Wire codec and the runtime method list

**Files:**
- Create: `src/remote/wire.ts`
- Modify: `src/db/driver.ts` (add `GRAPH_STORE_METHODS`)
- Test: `__tests__/remote-wire.test.ts`

**Interfaces:**
- Produces: `encodeWire(value: unknown): string`, `decodeWire<T>(text: string): T`. Maps become `{"$map":[[k,v],…]}` and Sets become `{"$set":[…]}`, recursively, with key order preserved. A plain object with a literal `$map` or `$set` key is escaped as `{"$obj":{…}}`.
- Produces: `export const GRAPH_STORE_METHODS: readonly GraphStoreMethodName[]` in `driver.ts`. `REMOTE_EXTRA_METHODS = ['getFileContents'] as const` lives in `wire.ts`.

- [ ] **Step 1: Write the failing tests**
  - `round-trips Map<string, Node>, Map<string, Set<string>>, nested arrays, null and undefined-dropping` deep-equals the original (undefined object fields dropped, as `JSON.stringify` does).
  - `escapes a user object that has a $map key` round-trips `{ $map: 1 }`.
  - `GRAPH_STORE_METHODS covers the GraphStoreMethodName union exactly`: a type-level exhaustiveness check (`type Missing = Exclude<GraphStoreMethodName, (typeof GRAPH_STORE_METHODS)[number]>; const _: [Missing] extends [never] ? true : false = true;`) plus a runtime check that there are no duplicates and the length is 34 (the union's size at upstream `0be8aa4`).
- [ ] **Step 2:** `npx vitest run __tests__/remote-wire.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `wire.ts` with a `JSON.stringify` replacer and a `JSON.parse` reviver, and add `GRAPH_STORE_METHODS` next to the union in `driver.ts`.
- [ ] **Step 4:** Run the tests → PASS. Run `npx tsc --noEmit` → clean.
- [ ] **Step 5:** Commit `feat(remote): wire codec and runtime GraphStore method list`.

---

### Task 2: Snapshot packing (client side)

**Files:**
- Create: `src/remote/snapshot-pack.ts`
- Modify: `src/db/spanner-push.ts`: move the per-file gate in `pushFileContents` (path containment, size cap, sha256 equals `contentHash`) into an exported `readVerifiedSource(projectRoot: string, rec: FileRecord): string | null`, and call it from `pushFileContents`.
- Test: `__tests__/snapshot-pack.test.ts`

**Interfaces:**
- Consumes: `CodeGraph`, `QueryBuilder.getAllFiles()`, `readVerifiedSource`.
- Produces:
  - `packSnapshot(projectRoot: string, opts: { includeSource: boolean; outDir: string }): Promise<PackedSnapshot>`
  - `interface PackedSnapshot { gzPath: string; sizeBytes: number; headSha: string | null; languages: string[]; extractorVersion: string | null; schemaVersion: number }`
  - `unpackSnapshot(gzPath: string, destDbPath: string): Promise<void>` decompresses to `destDbPath + '.tmp'`, then renames.
  - `SERVER_VERSION_FILE = 'server-version'` (inside `.spannercg/`), with `readServerVersion(projectRoot): string | null` and `writeServerVersion(projectRoot, v: string): void`.

- [ ] **Step 1: Write the failing tests.** The fixture is two TS files, as in `node-sqlite-backend.test.ts`, run with `CodeGraph.init(dir, { index: true })`.
  - `packs a WAL-mode index into a single-file snapshot`: unpack to a temp file, then open it with `createDatabase(p, { readOnly: true })`. `PRAGMA journal_mode` is not `wal`, there is no `-wal` sidecar, and `getCurrentVersion(db) === CURRENT_SCHEMA_VERSION`.
  - `adds file_contents with verified bodies`: there are rows for `a.ts` and `b.ts`, and `content` equals the file text.
  - `skips a body whose file changed after indexing`: edit `a.ts` before packing, and only the `b.ts` row exists.
  - `includeSource:false adds no file_contents table`.
  - `languages and extractorVersion come from the index`: `languages` equals `['typescript']`.
  - `does not modify the live .spannercg/spannercg.db`: its mtime and size are unchanged.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Use `VACUUM INTO '<outDir>/snapshot.db'` on the live connection. Open the copy read-write: set `PRAGMA journal_mode=DELETE`, create `file_contents(path TEXT PRIMARY KEY, content TEXT NOT NULL, content_hash TEXT NOT NULL)`, and insert `readVerifiedSource` bodies. Then gzip-stream it to `snapshot.db.gz`. `headSha` comes from `git rev-parse HEAD` (`execFileSync`, 5 s timeout, `null` on failure). `languages` is `Object.keys(stats.filesByLanguage)` sorted. `extractorVersion` comes from `getIndexBuildInfo().version`.
- [ ] **Step 4:** Run the new tests and `__tests__/stored-source-omni.test.ts` (it should skip or pass, unchanged) → PASS.
- [ ] **Step 5:** Commit `feat(remote): pack/unpack self-contained graph snapshots`.

---

### Task 3: SnapshotStore (local disk) and repo-id validation

**Files:**
- Create: `src/server/repo-id.ts`, `src/server/snapshot-store.ts`
- Test: `__tests__/server-snapshot-store.test.ts`

**Interfaces:**
- Produces: `isValidRepoId(id: string): boolean`, using the Global Constraints rule.
- Produces:
  ```ts
  interface SnapshotStore {
    put(repoId: string, version: string, gz: NodeJS.ReadableStream, maxBytes: number): Promise<{ sizeBytes: number }>; // throws PayloadTooLargeError
    openGz(repoId: string, version: string): NodeJS.ReadableStream;
    materialize(repoId: string, version: string): Promise<string>; // decompressed .db path in cache, idempotent
    delete(repoId: string, version: string): Promise<void>;          // also removes cache copy
    ping(): Promise<void>;
  }
  class LocalDiskSnapshotStore implements SnapshotStore { constructor(rootDir: string) }
  class PayloadTooLargeError extends Error {}
  ```
  Layout: `<root>/snapshots/<sha256(repoId) first 32 hex>/<version>.db.gz` and `<root>/cache/<same hash>/<version>.db`. A version must match `^[0-9a-f-]{36}$` (a UUID).

- [ ] **Step 1: Write the failing tests**
  - `isValidRepoId`: accepts `acme/payments-service` and `a.b_c-d`. Rejects `../x`, `a//b`, `./a`, `a/..`, `''`, a 129-character string and `a\\b`.
  - `put then materialize yields the original db bytes`.
  - `put aborts over maxBytes and leaves no file`: throws `PayloadTooLargeError`, and the directory listing is empty.
  - `rejects a non-UUID version`: throws before touching disk.
  - `all writes stay under rootDir`: after operations on `acme/x`, every path in a recursive walk of the tmp parent starts with `rootDir`.
  - `delete removes gz and cache`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Write to a `.part` file and rename. Count bytes in a `Transform` and destroy the stream once the count exceeds `maxBytes`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(server): local-disk snapshot store with hashed layout`.

---

### Task 4: Snapshot validation, RepoPool and query dispatch

**Files:**
- Create: `src/server/validate-snapshot.ts`, `src/server/repo-pool.ts`, `src/server/dispatch.ts`
- Test: `__tests__/server-repo-pool.test.ts`

**Interfaces:**
- Consumes: `SnapshotStore` (Task 3), `GRAPH_STORE_METHODS` and `REMOTE_EXTRA_METHODS` (Task 1), `createDatabase`, `QueryBuilder`, `SqliteStore`, `getCurrentVersion`, `CURRENT_SCHEMA_VERSION`.
- Produces:
  - `validateSnapshot(dbPath: string): { schemaVersion: number }`. It throws `SnapshotInvalidError(message)` when the file won't open read-only, the schema version is not equal to `CURRENT_SCHEMA_VERSION` (the message names both numbers), `PRAGMA quick_check` is not `ok`, or one of the tables `nodes`, `edges`, `files` or `project_metadata` is missing.
  - `class SnapshotHandle { readonly store: SqliteStore; readonly queries: QueryBuilder; getFileContents(paths: readonly string[]): Map<string, string>; close(): void }`. `getFileContents` returns an empty map when there is no `file_contents` table.
  - `class RepoPool { constructor(store: SnapshotStore, capacity: number); get(repoId: string, version: string): Promise<SnapshotHandle>; evict(repoId: string): void; size(): number; close(): void }`. It is an LRU keyed by `repoId@version`. Concurrent `get`s for the same key share one open. Asking for a new version of a repo closes that repo's older handle.
  - `dispatchQuery(h: SnapshotHandle, method: string, args: unknown[], projectNameTokens: string[] | undefined): Promise<unknown>`. The allowlist is `GRAPH_STORE_METHODS` minus `setMetadata` (snapshots are read-only), plus `REMOTE_EXTRA_METHODS`, with `getFileContents` routed to `h.getFileContents`. Anything else throws `MethodNotAllowedError`. Before calling, it runs `h.queries.setProjectNameTokens(new Set(tokens ?? []))` synchronously.

- [ ] **Step 1: Write the failing tests.** Use the fixture index packed with Task 2 and stored with Task 3.
  - `validateSnapshot accepts a packed snapshot`.
  - `validateSnapshot rejects schema skew naming both versions`: set `schema_versions` to 9 in a copy, and the message contains `9` and `10`.
  - `validateSnapshot rejects a truncated file`.
  - `dispatch getNodesByName returns the same nodes as a local SqliteStore`.
  - `dispatch rejects setMetadata and __proto__`.
  - `getFileContents returns stored bodies`.
  - `pool returns the new version after republish (Review Focus 4)`: `get(r, v1)`, then `get(r, v2)`. The v1 handle is closed, and `getNodesByName('added')` is found only in v2.
  - `pool evicts least-recently-used beyond capacity and closes it`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Open with `createDatabase(path, { readOnly: true })`, then `new QueryBuilder(db)`, then `new SqliteStore(q)`. If `QueryBuilder` prepares write statements eagerly and that fails read-only, open the file read-write on the private cache copy instead (it is never served for writes), and note the choice in a code comment.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(server): snapshot validation, repo pool, allowlisted dispatch`.

---

### Task 5: ServerRegistry (memory and Postgres)

**Files:**
- Create: `src/server/registry.ts` (interface and `MemoryServerRegistry`), `src/server/registry-pg.ts`, `src/server/schema.server.sql`
- Modify: `package.json` (add `pg` and `@types/pg`; `copy-assets` also copies `schema.server.sql` to `dist/server/`)
- Test: `__tests__/server-registry.test.ts`, which runs one shared contract suite against both implementations (Postgres only when `CG_TEST_DATABASE_URL` is set).

**Interfaces:**
- Produces:
  ```ts
  interface ServerRepoRow { repoId: string; currentVersion: string; headSha: string | null; languages: string[];
    extractorVersion: string | null; schemaVersion: number; sizeBytes: number; updatedAt: string /* ISO */ }
  type SnapshotMeta = Omit<ServerRepoRow, 'repoId' | 'currentVersion' | 'updatedAt'> & { version: string };
  interface ServerRegistry {
    listRepos(): Promise<ServerRepoRow[]>;                 // ordered by repoId
    getRepo(repoId: string): Promise<ServerRepoRow | null>;
    /** CAS: expected null = repo must not exist. Returns the version it replaced, or 'conflict'. */
    advance(repoId: string, expected: string | null, next: SnapshotMeta): Promise<{ previous: string | null } | 'conflict'>;
    listVersions(repoId: string): Promise<string[]>;      // newest first
    forgetVersions(repoId: string, versions: string[]): Promise<void>;
    dropRepo(repoId: string): Promise<string[]>;          // all versions, for deletion
    ping(): Promise<void>;
    close(): Promise<void>;
  }
  class PostgresServerRegistry implements ServerRegistry { static connect(url: string): Promise<PostgresServerRegistry> } // runs schema.server.sql idempotently
  ```
  Schema: `repos(repo_id text pk, current_version text not null, head_sha text, languages text[] not null, extractor_version text, schema_version int not null, size_bytes bigint not null, updated_at timestamptz not null default now())` and `snapshot_versions(repo_id text, version text, created_at timestamptz default now(), primary key(repo_id, version))`. `advance` is one transaction: either `INSERT … ON CONFLICT DO NOTHING` (expected null) or `UPDATE … WHERE current_version = $expected`. Zero rows means `'conflict'`.

- [ ] **Step 1: Write the failing contract tests**
  - `advance with expected null creates the repo; again with null → conflict`.
  - `advance with a stale expected → conflict, row unchanged`.
  - `two concurrent advances from the same expected: exactly one wins`, using `Promise.all`.
  - `listVersions newest first; forgetVersions removes them`.
  - `dropRepo returns every version and removes the row`.
- [ ] **Step 2:** Run → FAIL. Postgres locally: `docker run -d --rm -p 55432:5432 -e POSTGRES_PASSWORD=pw postgres:17` with `CG_TEST_DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres`.
- [ ] **Step 3:** Implement both.
- [ ] **Step 4:** Run with and without `CG_TEST_DATABASE_URL` → PASS / SKIP (Postgres part).
- [ ] **Step 5:** Commit `feat(server): registry with CAS version pointer (memory + Postgres)`.

---

### Task 6: Auth (Keycloak JWT and access policy)

**Files:**
- Create: `src/server/auth.ts`
- Test: `__tests__/server-auth.test.ts`. A fixture generates an RSA key pair with `crypto.generateKeyPairSync`, serves a JWKS and `/.well-known/openid-configuration` from an in-process `http` server, and signs tokens with `crypto.sign`.

**Interfaces:**
- Produces:
  ```ts
  type Role = 'cg-reader' | 'cg-publisher' | 'cg-admin';
  interface Principal { sub: string; username: string; roles: ReadonlySet<Role> } // roles expanded by implication
  class JwtVerifier {
    constructor(opts: { issuer: string; audience: string; fetchImpl?: typeof fetch; clockSkewSec?: number /* 60 */ });
    verify(bearer: string): Promise<Principal>; // throws AuthError(code: 'unauthorized', message)
  }
  interface RepoAccessPolicy { canRead(p: Principal, repoId: string): boolean; canPublish(p: Principal, repoId: string): boolean; canAdmin(p: Principal): boolean }
  const roleBasedPolicy: RepoAccessPolicy;
  ```
  JWKS comes from discovery `jwks_uri`, is cached, and is refetched on an unknown `kid` at most once per 30 s. Only `RS256` is accepted.

- [ ] **Step 1: Write the failing tests**
  - `valid token → principal with expanded roles`: a `cg-publisher` token has `cg-reader` too.
  - `expired`, `wrong issuer`, `alg none`, `bad signature` → `AuthError`.
  - `aud "account" only → message names expected audience and "audience mapper" (Review Focus 1)`.
  - `unknown kid triggers one JWKS refetch, then succeeds after rotation`.
  - `client role under resource_access[audience] is honoured`.
  - `error messages never contain the token string`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `crypto.createPublicKey({ key: jwk, format: 'jwk' })` and `crypto.verify('RSA-SHA256', …)`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(server): Keycloak JWT verification and role policy`.

---

### Task 7: HTTP app (routes, errors, metrics, health)

**Files:**
- Create: `src/server/app.ts`, `src/server/errors.ts`, `src/server/metrics.ts`
- Test: `__tests__/server-app.test.ts`. The app runs in-process on port 0 with `MemoryServerRegistry`, `LocalDiskSnapshotStore` in a tmp dir and the Task 6 JWKS fixture.

**Interfaces:**
- Consumes: Tasks 1 and 3–6.
- Produces: `createApp(deps: { registry: ServerRegistry; snapshots: SnapshotStore; pool: RepoPool; verifier: JwtVerifier; policy: RepoAccessPolicy; maxSnapshotBytes: number; metricsPublic: boolean; log: (rec: Record<string, unknown>) => void }): http.Server`.
- Routes (repo id = one URL-decoded segment, validated by `isValidRepoId`, else 400 `bad_request`):
  - `GET /healthz` returns 200 `{ ok: true }`, or 503 with the failing dependency named. No auth.
  - `GET /metrics` returns Prometheus text: `cg_requests_total{route,status}`, `cg_query_seconds` (summary sum/count), `cg_pool_open`, `cg_publishes_total{result}`. It needs `cg-admin` unless `metricsPublic`.
  - `GET /v1/repos` (reader) returns `{ repos: ServerRepoRow[] }`.
  - `GET /v1/repos/:id` (reader) returns the row, or 404.
  - `POST /v1/repos/:id/query` (reader). The body is a wire-encoded `{ method, args, projectNameTokens? }` and the response is wire-encoded `{ result }`.
  - `GET /v1/repos/:id/snapshot` (publisher) returns gzip with `ETag: "<version>"`. A matching `If-None-Match` gets 304.
  - `PUT /v1/repos/:id/snapshot` (publisher). It requires either `If-Match: "<v>"` or `If-None-Match: *` (400 if neither). Headers `X-CG-Head-Sha`, `X-CG-Languages` (comma-separated) and `X-CG-Extractor-Version` are read. The flow is: put → materialize → validate → `advance` → delete versions beyond the newest two → 201 `{ version }`. Validation failure gives 422 and deletes the file. A CAS conflict gives 409 and deletes the file.
  - `DELETE /v1/repos/:id` (admin) runs `dropRepo`, deletes every snapshot, runs `pool.evict`, and returns 204.
- Logs are one JSON line per request (`method`, `route`, `repo`, `status`, `ms`, `sub`) with no headers.

- [ ] **Step 1: Write the failing tests**
  - `publish → list → query getNodesByName → fetch snapshot ETag/304`.
  - `missing token 401; reader cannot PUT 403; publisher cannot DELETE 403`.
  - `stale If-Match → 409 and no orphan file`.
  - `snapshot with schema skew → 422 snapshot_invalid`.
  - `upload over maxSnapshotBytes → 413 (Review Focus 5)`.
  - `repo ids ../x, %2e%2e, a%2F%2Fb → 400; no file created outside snapshot dir (Review Focus 5)`.
  - `query method setMetadata → 400 method_not_allowed`.
  - `third publish deletes the oldest version`.
  - `log lines never contain "Bearer"`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `node:http`, a small route table and one `sendError(res, ServerHttpError)`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(server): HTTP API for publish, query, list, drop`.

---

### Task 8: Client profile and OIDC tokens

**Files:**
- Create: `src/remote/server-profile.ts`, `src/remote/oidc-client.ts`
- Modify: `src/setup/global-config.ts` (add `server?: { url: string; issuer: string; clientId: string }` to `GlobalSpannerConfig`, and keep the block when other fields are written)
- Test: `__tests__/remote-oidc.test.ts`, using a fake Keycloak (`http` server) for discovery, `/protocol/openid-connect/auth/device` and `/token`.

**Interfaces:**
- Produces:
  - `interface ServerProfile { url: string; issuer: string; clientId: string; clientSecret?: string }`
  - `resolveServerProfile(env = process.env): ServerProfile | null`. If `SPANNERCG_SERVER_URL` is set, all values come from env. Otherwise they come from the config `server` block, and `clientSecret` is only ever read from env.
  - `writeServerProfile(p: Omit<ServerProfile, 'clientSecret'>): void`
  - `class TokenProvider { constructor(p: ServerProfile, opts?: { fetchImpl?: typeof fetch; credentialsPath?: string }); getAccessToken(): Promise<string> }`. With `clientSecret` it uses client credentials; otherwise it uses the stored refresh token. It caches the access token until 30 s before `exp`.
  - `deviceLogin(p: ServerProfile, prompt: (verificationUriComplete: string, userCode: string) => void, opts?): Promise<void>`. It polls, honouring `interval` and `slow_down`, and stores `{ [issuer + ' ' + clientId]: { refresh_token } }` in `credentials.json` (0600, created under `globalConfigDir()`).
  - `class AuthRequiredError extends Error`. Its message is `Not logged in to <url> — run \`spannercg login\``.

- [ ] **Step 1: Write the failing tests**
  - `env profile wins over file; secret never read from file`.
  - `writeServerProfile preserves existing Spanner keys`.
  - `resolveConnectionProfile() stays null with only a server block` (so `index` and `sync` stay local).
  - `device login stores refresh token with mode 0600`.
  - `client credentials path never writes credentials.json`.
  - `invalid_grant on refresh → AuthRequiredError mentioning spannercg login (Review Focus 3)`.
  - `access token reused until near expiry`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `fetch` and form-encoded bodies.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(remote): server profile and Keycloak token provider`.

---

### Task 9: ServerClient and HttpStore

**Files:**
- Create: `src/remote/server-client.ts`, `src/remote/http-store.ts`
- Test: `__tests__/remote-http-store.test.ts`, against the Task 7 app in-process, with `TokenProvider` stubbed to a signed fixture token.

**Interfaces:**
- Consumes: Tasks 1, 7, 8.
- Produces:
  ```ts
  class ServerError extends Error { constructor(readonly code: string, readonly status: number, message: string) }
  class ServerUnreachableError extends Error {} // message names the URL and the timeout
  class ServerClient {
    constructor(p: ServerProfile, tokens: TokenProvider, opts?: { timeoutMs?: number; fetchImpl?: typeof fetch });
    readonly label: string;                                  // p.url
    listRepos(): Promise<RegistryRepoRow[]>;                 // mapped: graph_database = repoId, updated_at = updatedAt, artifact_policy 'optional', writer_epoch 0, others null
    getRepo(repoId: string): Promise<ServerRepoRow | null>;
    query<T>(repoId: string, method: string, args: unknown[], projectNameTokens?: string[]): Promise<T>;
    downloadSnapshot(repoId: string, destGz: string, ifNoneMatch?: string): Promise<{ version: string } | 'not-modified'>;
    uploadSnapshot(repoId: string, packed: PackedSnapshot, ifMatch: string | null): Promise<{ version: string }>;
  }
  function createServerClient(p: ServerProfile): ServerClient;
  class HttpStore implements GraphStore { // + getFileContents, setProjectNameTokens, getProjectNameTokens, close
    constructor(client: ServerClient, repoId: string);
  }
  ```
  GETs and queries are retried once on a network error or 5xx. PUT is never retried. Each attempt is bounded by `timeoutMs` through `AbortSignal.timeout`.

- [ ] **Step 1: Write the failing tests**
  - `every GRAPH_STORE_METHODS call through HttpStore equals the local SqliteStore result`: a table-driven loop with representative args from the fixture.
  - `getFileContents returns stored bodies`.
  - `projectNameTokens are sent and change searchNodes ranking identically to local`.
  - `404 → ServerError repo_not_found`.
  - `hung server → ServerUnreachableError within timeoutMs*2+slack, one retry (Review Focus 2)`: a server that accepts and never responds, with `timeoutMs` 200.
  - `PUT is not retried on 500`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(remote): ServerClient and HttpStore`.

---

### Task 10: CodeGraph attach to server, plus the parity test

**Files:**
- Modify: `src/index.ts`
  - Add `type RemoteAttachStore = GraphStore & { setProjectNameTokens(t: Set<string>): void; getProjectNameTokens(): Set<string>; close(): Promise<void> }`.
  - The constructor's `attach?: { store: RemoteAttachStore }`. Keep `spannerStore` for Spanner-only write paths (`attach.store instanceof SpannerStore ? attach.store : null`). Add a `remoteStore: RemoteAttachStore | null` field, used by `close()` and by the project-name-tokens read at about line 1882.
  - `getRemoteGraphOps()` returns `null` unless the remote store is a `SpannerStore`.
  - Add `static openAttachedToServer(client: ServerClient, repoId: string, displayRoot: string): Promise<CodeGraph>`. It probes `getMetadata('schema_version')`: `null` raises the same "no graph yet" style error, and `repo_not_found` raises `AttachResolutionError('repo-not-registered', …)`. It wraps the store in `BatchingStore.forRequest` exactly as `openAttachedFromConfig` does.
  - `openAttached(root)` tries the server first: when `resolveServerProfile()` and `attachRepoIdentity(root)` are both non-null, it calls `openAttachedToServer`.
- Modify: `src/db/attach-resolver.ts`: `hasAttachIdentity` is also true when there's a committed repo id and `resolveServerProfile(env) !== null`.
- Test: `__tests__/server-parity.test.ts`

**Interfaces:**
- Consumes: Tasks 2 and 7–9.
- Produces: `CodeGraph.openAttachedToServer` (used by Task 11).

- [ ] **Step 1: Write the failing parity test (the main guard).** Index a fixture with at least three files and a cross-file call chain (reuse `__tests__/fixtures` if a suitable multi-file TS project exists, else create one inline). `packSnapshot`, then publish to the in-process app. Open `local = CodeGraph.open(dir)` and `remote = CodeGraph.openAttachedToServer(client, 'acme/fixture', dir)`. Assert:
  - `ToolHandler(local).execute('spannercg_explore', { query })` text equals the same call on `remote`, for three queries (a flow question, a symbol name, a misspelled symbol).
  - `getCallers`, `getCallees` and `getImpactRadius` give deep-equal results for the chain's middle function.
  - `hasAttachIdentity(dir with spannercg.json {repoId}, env with SPANNERCG_SERVER_URL)` is true.
  - `openAttached` on an unpublished repo id rejects with `AttachResolutionError` reason `repo-not-registered`.
  - With the checkout's files deleted, `remote` explore output still contains the function bodies (from `file_contents`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the `src/index.ts` and `attach-resolver.ts` changes.
- [ ] **Step 4:** Run the parity test plus `npm test` → PASS, matching the Task 0 baseline except for the new tests.
- [ ] **Step 5:** Commit `feat: attach CodeGraph to cg-server; local/server parity test`.

---

### Task 11: Cross-repo routing (RepoRouter, MCP engine, `repos`)

**Files:**
- Modify: `src/mcp/repo-router.ts`
  - Add to `RepoRouterDeps`: `openRepo?: (repo: RepoInfo, displayRoot: string) => Promise<CodeGraph>` and `label?: string`. `open()` uses `openRepo` when it is present, skipping the Spanner `cfg`. `instanceLabel` returns `deps.label` when set.
  - Add `static forServer(client: ServerClient): RepoRouter`. It passes `reg` as `{ instance: client.label }` (never dereferenced when `openRepo` is set), `listRepos: () => client.listRepos()`, `openRepo: (r, root) => CodeGraph.openAttachedToServer(client, r.repoId, root)` and `label: client.label`.
- Modify: `src/mcp/engine.ts` (`configureRepoRouter`) and `src/bin/codegraph.ts` (`buildCliRepoRouter`): try the server profile first, then fall back to `resolveRegistryCoords()`.
- Test: `__tests__/server-repo-router.test.ts`

- [ ] **Step 1: Write the failing tests**
  - `forServer lists repos from the server and resolves a partial name`: `fixture` resolves to `acme/fixture`.
  - `open() via repo name answers explore`.
  - `republish changes updatedAt → router reopens and serves the new symbol (Review Focus 4)`.
  - `no server profile → falls back to Spanner coords path unchanged`: the existing `__tests__/mcp-roots.test.ts` and router tests pass.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(mcp): cross-repo routing over cg-server`.

---

### Task 12: CLI commands `login`, `connect --server`, `publish`, `pull`

**Files:**
- Create: `src/remote/cli-commands.ts`. Command bodies go here to keep `codegraph.ts` thin.
- Modify: `src/bin/codegraph.ts`: register `login`, `publish [path]`, `pull [path]`, and `--server <url> --issuer <url> --client-id <id>` on `connect`. With `--server`, `connect` writes the profile, runs `deviceLogin`, prints the repo count, then hints `spannercg install`.
- Test: `__tests__/server-cli-e2e.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 8, 9.
- Produces: `runPublish(projectRoot: string, opts: { includeSource: boolean }, client: ServerClient): Promise<{ version: string }>` and `runPull(projectRoot: string, opts: { force: boolean }, client: ServerClient): Promise<'updated' | 'not-modified'>`.
  - `runPublish` reads the repo id with `readCommittedRepoId`; if it is absent, it errors with "commit a repoId in spannercg.json". It uses `readServerVersion` for `If-Match`, then `writeServerVersion` on success. On 409 it errors with: `The server has a newer snapshot of <repo>. Run: spannercg pull && spannercg sync && spannercg publish`.
  - `runPull` refuses (exit 1) when `.spannercg/spannercg.db` exists without a `server-version` marker, unless `force` is set. It refuses while `.spannercg/spannercg.lock` is held. It uses `If-None-Match` set to the marker.

- [ ] **Step 1: Write the failing end-to-end test.** Two clone directories of one fixture against the in-process app:
  - Clone A: `index` → `runPublish` → a version is returned and the marker is written.
  - Clone B (fresh, no `.spannercg/`): `runPull` → `'updated'`. Then `CodeGraph.open(B).sync()` reports 0 changed files.
  - Clone B: edit a file, `sync`, `runPublish` → a new version.
  - Clone A: `runPublish` again without pulling → rejects with the 409 guidance text.
  - Clone A: `runPull` → `'updated'`. A second `runPull` → `'not-modified'`.
  - A third directory with its own local index and no marker: `runPull` rejects unless `force`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Do not modify `index` or `sync`: with only a server block, `resolveConnectionProfile()` is null, so they stay local (pinned in Task 8).
- [ ] **Step 4:** Run → PASS. Then `npm run build && node dist/bin/codegraph.js publish --help` shows the command.
- [ ] **Step 5:** Commit `feat(cli): login, connect --server, publish, pull`.

---

### Task 13: Server entry point, packaging and docs

**Files:**
- Create: `src/server/main.ts` (`loadServerConfig(env): ServerConfig` plus `main()`), `Dockerfile`, `deploy/docker-compose.yml`, `deploy/keycloak/realm-spannercg.json`, `deploy/README.md`, `deploy/ci/gitlab-ci.example.yml`
- Modify: `package.json` (add bin `"spannercg-server": "./dist/server/main.js"` and chmod it in `build`), `README.md` (a short "Self-host with cg-server" section linking `deploy/README.md`)
- Test: `__tests__/server-config.test.ts`

**Interfaces:**
- `loadServerConfig` reads the Global Constraints server env vars. It throws one error listing every missing required var (`CG_DATABASE_URL`, `CG_SNAPSHOT_DIR`, `CG_OIDC_ISSUER`, `CG_OIDC_AUDIENCE`). `main()` wires Tasks 3–7, listens, and on `SIGTERM` closes the server, the pool and the registry.
- Compose services: `postgres:17` with a volume, `cg-server` built from `Dockerfile` with a `snapshots` volume and port `7400`, and `keycloak` under the `dev` profile only (`quay.io/keycloak/keycloak:26.0`, `start-dev --import-realm`).
- The realm export contains the realm `spannercg`; realm roles `cg-reader`, `cg-publisher` and `cg-admin`; a public client `spannercg-cli` with device grant enabled; a confidential client `spannercg-ci` with a service account holding `cg-publisher`; and an **audience mapper** adding `spannercg` to access tokens (`CG_OIDC_AUDIENCE=spannercg`).
- The CI example runs: `spannercg pull || true; spannercg sync || spannercg index; spannercg publish || (spannercg pull && spannercg sync && spannercg publish)`, with the `SPANNERCG_*` env vars and a `.spannercg/` cache.

- [ ] **Step 1: Write the failing tests**
  - `missing env lists all missing vars`.
  - `defaults: listen 0.0.0.0:7400, pool 16, max 1 GiB, metrics private`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `main.ts`, the Dockerfile (multi-stage: `node:22-slim` builds, the runtime copies `dist`, `node_modules --omit=dev` and the schema assets, and runs as a non-root user) and the deploy files.
- [ ] **Step 4:** Run the tests → PASS. Manual smoke test: `docker compose -f deploy/docker-compose.yml --profile dev up -d --build`. Then `curl -s localhost:7400/healthz` returns `{"ok":true}`. Then `spannercg connect --server http://localhost:7400 --issuer http://localhost:8080/realms/spannercg --client-id spannercg-cli` logs in, and `spannercg publish` followed by `spannercg repos` lists the repo. Record the output in the PR.
- [ ] **Step 5:** Commit `feat(server): entry point, Docker image, compose + Keycloak realm, docs`.
