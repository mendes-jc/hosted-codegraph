# Self-hosting cg-server

cg-server is a self-hosted backend for spannercg. Use it instead of Google Cloud Spanner. It has three parts:

- **CI publishes** each repo's code graph as a snapshot (`spannercg publish`).
- **The server** keeps the snapshots on disk and the list of repos in Postgres. It answers agents' graph queries with the same SQLite code that local mode uses.
- **Engineers' agents** query it over MCP. Engineers log in with Keycloak; they don't need a local index.

## What you need

- Docker (or any container platform) for the `cg-server` image and Postgres 17.
- A Keycloak realm, either your existing one or the bundled dev realm.
- Disk for snapshots. A compressed snapshot is usually a few MB to a few hundred MB per repo. The server keeps the current and the previous one per repo, plus an unpacked copy of each repo that is in use.

## Try it locally

```sh
cd deploy
docker compose --env-file dev.env --profile dev up -d --build
curl -s localhost:7400/healthz          # {"ok":true}
```

This starts Postgres, cg-server on `:7400` and Keycloak on `:8080`. Keycloak is loaded with the `spannercg` realm and a user `dev` / `dev` who has the `cg-admin` role.

```sh
spannercg connect --server http://localhost:7400 \
  --issuer http://localhost:8080/realms/spannercg --client-id spannercg-cli
# open the printed URL, sign in as dev/dev, confirm the code

cd ~/code/some-repo
echo '{"repoId": "team/some-repo"}' > spannercg.json
spannercg index && spannercg publish
spannercg repos
```

## Production

1. **Keycloak.** Create the following in your realm. `keycloak/realm-spannercg.json` shows the same setup, but it is a **dev reference**: it contains a `dev`/`dev` admin user and a placeholder CI secret. If you import it anywhere else, first delete the `dev` user and regenerate the `spannercg-ci` client secret.
   - Realm roles `cg-reader`, `cg-publisher` (which includes `cg-reader`) and `cg-admin` (which includes `cg-publisher`).
   - A **public** client `spannercg-cli` with *OAuth 2.0 Device Authorization Grant* enabled.
   - A **confidential** client `spannercg-ci` with *Service accounts* enabled. Give its service account the `cg-publisher` role.
   - An **audience mapper** on both clients (Mapper type *Audience*, *Included Custom Audience* = `spannercg`, *Add to access token* on). **Without it, Keycloak issues tokens with `aud: account`, and the server rejects them** with a message that mentions the audience mapper.
   - Grant `cg-reader` to engineers, for example through a group.
2. **Configure the server** through environment variables:

   | Variable | Required | Default | Meaning |
   |---|---|---|---|
   | `CG_DATABASE_URL` | yes | | Postgres URL for the registry |
   | `CG_SNAPSHOT_DIR` | yes | `/data/snapshots` in the image | Snapshot storage (a volume) |
   | `CG_OIDC_ISSUER` | yes | | Realm URL exactly as it appears in tokens' `iss`, e.g. `https://sso.example.com/realms/eng` |
   | `CG_OIDC_AUDIENCE` | yes | | `spannercg` (must match the audience mapper) |
   | `CG_OIDC_DISCOVERY_URL` | no | the issuer | Where the server itself reaches Keycloak, if that differs from the issuer (internal DNS) |
   | `CG_LISTEN` | no | `0.0.0.0:7400` | |
   | `CG_POOL_SIZE` | no | `16` | Unpacked repos kept open |
   | `CG_MAX_SNAPSHOT_BYTES` | no | `1073741824` | Largest upload accepted (compressed) |
   | `CG_METRICS_PUBLIC` | no | `false` | `true` lets `/metrics` be scraped without a token |

3. **Run it** with `docker compose up -d` (without the `dev` profile), or run the image on your own platform. Put TLS in front of it with your usual ingress or reverse proxy. Clients use the URL in `SPANNERCG_SERVER_URL` / `connect --server`.

## Publishing from CI

See `ci/gitlab-ci.example.yml`. Install the CLI in CI from your own build of this fork (set `SPANNERCG_NPM_SPEC`, for example to a tarball from `npm pack` in your package registry). The npm package called `spannercg` is a different project. The job runs one publish at a time per project, and it skips commits that are no longer the head of the default branch, so a late pipeline can't overwrite a newer graph. Each repo commits `spannercg.json` with its `repoId`, and the CI variables provide the server and the `spannercg-ci` client secret. A pipeline pulls the current snapshot, runs an incremental sync, and publishes. If another pipeline published first, the server answers 409. The job then pulls again, syncs and retries once.

## Engineers

```sh
spannercg connect --server https://cg.example.com --issuer https://sso.example.com/realms/eng
spannercg install          # wire up your agents (MCP)
```

After that, agents answer questions about any published repo. In a checkout, the `repoId` in `spannercg.json` selects the repo. From anywhere, the agent can name the repo instead. Run `spannercg login` again if your session expires.

## Operations

- **Health:** `GET /healthz` (no auth) checks Postgres and the snapshot volume.
- **Metrics:** `GET /metrics` (Prometheus text format) needs a `cg-admin` token unless `CG_METRICS_PUBLIC=true`. It exposes `cg_requests_total{route,status}`, `cg_publishes_total{result}`, `cg_query_seconds` and `cg_pool_open`.
- **Logs:** one JSON line per request (method, route, repo, status, ms, sub). Tokens and headers are never logged.
- **Backups:** back up Postgres and the snapshot volume together. If you lose the volume, re-run the publish jobs; if you lose Postgres, republish to re-register the repos.
- **Removing a repo:** `DELETE /v1/repos/<url-encoded repoId>` with a `cg-admin` token.
