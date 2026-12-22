# Self-hosted backend for SpannerCG — design

Date: 2026-12-22
Status: approved in conversation, pending written-spec review
Base: fork of https://github.com/cloudspannerecosystem/spannercg (MIT)

## 1. Goal

Run SpannerCG's shared code graph in our own environment, with no Google Cloud
dependency, so the team's coding agents read one shared, centrally published
graph. Team first; the design must grow to company-wide use without client
changes.

### What the user said

- Audience: the team now, possibly company-wide later.
- Infrastructure: not decided, so it must be portable.
- Auth: Keycloak, the same flow used in "the portal".
- Approach: A (serve per-repo SQLite snapshots), sections 1–3 approved.

### Assumptions (to confirm)

- The Keycloak flow is OIDC. The CLI and MCP server use the **device
  authorization grant**, and CI uses **client credentials**. If the portal's
  flow differs, section 6 changes, not the rest.
- One writer per repo: CI or a platform engineer publishes; engineers only
  read.
- Snapshot size is up to tens of MB compressed per repo.

### Success criteria

1. An engineer runs `spannercg connect --server <url>`, logs in through
   Keycloak, opens an onboarded repo, and `spannercg_explore` answers from the
   server.
2. For the same fixture repo, `explore`, `callers`, `callees` and `impact`
   return **identical** output from local SQLite and from the server (the
   parity test).
3. A CI job publishes and syncs a repo with a service-account token, and two
   concurrent publishes cannot silently overwrite each other.
4. `docker compose up` brings up a working server, Postgres and storage on a
   single VM.
5. No Google Cloud credentials, SDK calls or network access are needed in the
   `server` backend path.

## 2. Background: how SpannerCG stores the graph today

- Indexing always builds a local SQLite graph (`.spannercg/spannercg.db`,
  `node:sqlite`, FTS5) through `QueryBuilder` (`src/db/queries.ts`).
- Reads go through the async `GraphStore` interface (`src/db/driver.ts`).
  `SqliteStore` wraps `QueryBuilder`, and `SpannerStore` is the remote
  implementation, wired in `wireAttachedLayers` (`src/index.ts`).
- Spanner publishing pushes row diffs (`src/db/spanner-push.ts`). Spanner sync
  has no state of its own: it hydrates a scratch DB from Spanner
  (`src/db/spanner-hydrate.ts`).
- The cross-repo registry (`src/registry/schema.registry.sql`,
  `registry-store.ts`, `registry-push.ts`) lists repos, file fingerprints,
  symbol defs and refs, and a job ledger.
- The backend kind is `'cloud' | 'omni'` (`src/db/connection-profile.ts`).

## 3. Approach

The server stores and serves the **SQLite graph files CI already produces**,
and answers reads with the existing `SqliteStore` / `QueryBuilder`. The
registry moves to Postgres. Clients get an `HttpStore` behind `GraphStore`.

Rejected:

- **Postgres graph server.** It means porting the 3k-line Spanner store and
  writing a new push pipeline (about 4–5k lines that must stay in step with
  `QueryBuilder`), with a high risk of answers drifting. It can be added later
  behind the same HTTP API if whole-file sync becomes a bottleneck.
- **Laptops connecting to Postgres directly.** It puts database credentials on
  every laptop and has no clean place for Keycloak or per-repo access.

## 4. Architecture

```
 CI job (per repo)                     cg-server (Docker)                 Engineer laptop
 ─────────────────                     ──────────────────                 ───────────────
 GET  snapshot (cache)  ◀────────────  /v1/repos/:id/snapshot             spannercg serve --mcp
 spannercg sync/index                  ├─ Auth: Keycloak JWT check        │  CodeGraph (attach mode)
 PUT  snapshot ──────────────────────▶ ├─ SnapshotStore (volume → S3)     │   └─ HttpStore ──HTTPS──▶ /v1/repos/:id/query
   (client-credentials token)          ├─ RepoPool: read-only SqliteStore │  (device-flow token)
                                       ├─ Registry: Postgres              spannercg repos / dashboard
                                       └─ /healthz /metrics
```

### 4.1 Server units

| Unit | Responsibility | Depends on |
|---|---|---|
| `cg-server` entry (`src/server/`) | HTTP routing (`node:http`, no framework), auth middleware, JSON errors | the units below |
| `Auth` | Validate Keycloak JWTs (JWKS cache, refresh on unknown `kid`; check `iss`, `aud`, `exp`); map roles; consult `RepoAccessPolicy` | realm JWKS URL |
| `SnapshotStore` (interface) | Put, get and list versioned snapshots; atomic pointer flip; delete after a grace period. v1: `LocalDiskSnapshotStore` | volume |
| `RepoPool` | LRU of read-only `SqliteStore` handles keyed by (repo, version); reopen when the pointer changes; close evicted handles | `SnapshotStore` |
| `RegistryStore` (interface) | The current registry operations. v1: `PostgresRegistryStore` | Postgres |
| `RepoAccessPolicy` (interface) | `canRead(user, repo)`, `canPublish`, `canAdmin`. v1: role-based only, every reader sees every repo | `Auth` claims |

Snapshots are stored zstd-compressed and decompressed to a local cache
directory to be opened. The pool opens files read-only.

### 4.2 Client units

- Backend kind becomes `'cloud' | 'omni' | 'server'`. The `server` profile is
  `{ backend: "server", url, keycloak: { issuer, clientId } }` in
  `~/.config/spannercg/config.json`.
- **`HttpStore`** implements `GraphStore`, plus any extra methods attach mode
  calls on the remote store (`getRemoteGraphOps`). Each call is
  `POST /v1/repos/:id/query { method, args }`. The method list comes from
  `GraphStoreMethodName`, so the server allowlist and the client stay in step
  by construction.
- **Token provider:** device-code login on `connect`. The refresh token goes
  in `~/.config/spannercg/credentials.json` (0600) and is refreshed silently.
  In CI, a client-credentials token comes from `CG_CLIENT_ID` and
  `CG_CLIENT_SECRET`.
- Unchanged: extraction, SCIP, census, MCP tools, CLI read commands, the
  dashboard UI (it reads through the store).

**First implementation task (de-risking):** list every `SpannerStore` method
that attach mode, the portal and the MCP tools call outside `GraphStore`.
`HttpStore` must cover each one or the caller must be adapted.

## 5. Data flow

### 5.1 Publish (first index)

1. Get a client-credentials token.
2. `spannercg index [--scip …]` builds `.spannercg/spannercg.db` locally.
3. `PUT /v1/repos/:id/snapshot` with a compressed body, `If-Match:
   <version>` (or `If-None-Match: *` for a new repo), and metadata `head_sha`,
   `languages`, `extractor_version`, `schema_version`.
4. The server stores the file as a new version, then validates it: it opens
   read-only, the schema version is supported, and `PRAGMA quick_check`
   passes. If validation fails, the server returns `snapshot_invalid` and
   deletes the file.
5. The server **derives registry rows from the snapshot** using the existing
   `registry-push` derivation, then upserts the registry rows and moves the
   snapshot pointer in **one Postgres transaction**.
6. It returns `{ version }`. A stale `If-Match` returns `409
   version_conflict`.

### 5.2 Sync

`GET /v1/repos/:id/snapshot` (`If-None-Match` skips the download when the CI
cache is current) → existing local incremental `sync` → `PUT` with
`If-Match`. On `409`, download again and retry once, then fail the job.

### 5.3 Read

Attach mode resolves `repoId` from `spannercg.json` as today. `HttpStore`
sends the batched `GraphStore` calls; traversal already makes one call per BFS
level. The server checks auth and the access policy, then dispatches to
`RepoPool`.

### 5.4 Registry and administration

- `GET /v1/repos` lists repos (`spannercg repos`, MCP `spannercg_list_repos`).
- `GET /v1/symbols/...` handles cross-repo symbol lookups, covering the
  current registry read operations.
- `DELETE /v1/repos/:id` (`cg-admin`) deletes registry rows; snapshots are
  deleted after a grace period.

## 6. Auth

- Keycloak realm roles: `cg-reader`, `cg-publisher`, `cg-admin`.
- Every endpoint except `/healthz` requires a valid token.
  `/metrics` requires `cg-admin` or a separate bind address (configurable).
- Logs never include tokens.
- Company-wide growth: `RepoAccessPolicy` later maps Keycloak groups to repo
  patterns. Not in v1.

## 7. Errors

The server returns typed JSON errors: `unauthorized` (401), `forbidden`
(403), `repo_not_found` (404), `version_conflict` (409), `snapshot_invalid`
(422), `method_not_allowed` (400), `internal` (500).

`HttpStore` maps them to the errors the engine already reports. For example,
`repo_not_found` becomes the existing "repo not indexed on the shared
instance" message, so agents still fall back to their built-in tools.

If the server can't be reached, the client fails fast with one clear message
after a bounded timeout and a single retry. It never hangs.

## 8. Operations

- One Docker image (`cg-server`). `deploy/docker-compose.yml` runs the server,
  Postgres and a snapshot volume, with an example Keycloak client and realm
  export.
- Configuration is environment variables only (`CG_DATABASE_URL`,
  `CG_SNAPSHOT_DIR`, `CG_OIDC_ISSUER`, `CG_OIDC_AUDIENCE`, `CG_POOL_SIZE`,
  `CG_LISTEN`).
- `/healthz` checks that Postgres and the snapshot directory are reachable.
- `/metrics` (Prometheus format) reports request and query latency, pool
  size, hits and evictions, and publish counts.
- Logs are structured JSON.

## 9. Testing

- Unit: JWT validation against a local JWKS fixture (valid, expired, wrong
  audience, unknown `kid`), method allowlist, `If-Match` conflict, snapshot
  validation failures, pool eviction and reopen.
- **Parity (main guard):** index a fixture repo, run `explore`, `callers`,
  `callees` and `impact` through local `SqliteStore` and through `HttpStore` →
  in-process `cg-server`, and assert identical output.
- Registry: `PostgresRegistryStore` against a throwaway Postgres container,
  following the existing `*-omni.test.ts` pattern (skipped when not
  available).
- End to end: publish → sync → read with a mocked token issuer.

## 10. Out of scope for v1

Per-repo access rules (only the policy hook exists), an S3 or MinIO snapshot
store (only the interface exists), a Helm chart, hosting the MCP endpoint
remotely (agents still run `spannercg serve --mcp` locally), browser login for
the dashboard, and removing the Spanner and Omni backends (kept so upstream
changes stay easy to merge).

## 11. Risks

- **Methods outside `GraphStore`.** Attach mode may use `SpannerStore` methods
  outside `GraphStore`. This is listed as the first task (§4.2).
- **Whole-file upload cost.** Very large repos make each publish expensive.
  Mitigations: compression, and `If-None-Match` caching. If needed later, the
  fallback is a Postgres graph store behind the same API.
- **Schema version skew** between the CLI that published a snapshot and the
  server. The server rejects unsupported versions at upload (§5.1), and
  `RepoPool` refuses to open them.
- **Registry derivation is Spanner-shaped.** `registry-push` may assume a
  Spanner write path, so the derivation step may need extracting into a pure
  function before the Postgres port.
