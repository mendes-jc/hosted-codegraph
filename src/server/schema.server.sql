-- SPDX-License-Identifier: MIT
-- cg-server registry: repos and their snapshot versions. Idempotent.
CREATE TABLE IF NOT EXISTS repos (
  repo_id            TEXT PRIMARY KEY,
  current_version    TEXT NOT NULL,
  head_sha           TEXT,
  languages          TEXT[] NOT NULL DEFAULT '{}',
  extractor_version  TEXT,
  schema_version     INTEGER NOT NULL,
  size_bytes         BIGINT NOT NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS snapshot_versions (
  repo_id     TEXT NOT NULL,
  version     TEXT NOT NULL,
  seq         BIGSERIAL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_id, version)
);
