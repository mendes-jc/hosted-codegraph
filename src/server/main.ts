#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * spannercg-server: the self-hosted cg-server process.
 * Configuration comes only from env (see loadServerConfig); logs are JSON lines on stdout.
 */

import * as fs from 'fs';
import { createApp } from './app';
import { roleBasedPolicy, JwtVerifier } from './auth';
import { PostgresServerRegistry } from './registry-pg';
import { RepoPool } from './repo-pool';
import { LocalDiskSnapshotStore } from './snapshot-store';

export interface ServerConfig {
  databaseUrl: string;
  snapshotDir: string;
  oidcIssuer: string;
  oidcAudience: string;
  /** Internal URL to fetch discovery/JWKS from, when it differs from the public issuer. */
  oidcDiscoveryUrl?: string;
  host: string;
  port: number;
  poolSize: number;
  maxSnapshotBytes: number;
  metricsPublic: boolean;
}

const REQUIRED = ['CG_DATABASE_URL', 'CG_SNAPSHOT_DIR', 'CG_OIDC_ISSUER', 'CG_OIDC_AUDIENCE'] as const;

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer (got "${raw}")`);
  return n;
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const missing = REQUIRED.filter((k) => !env[k]?.trim());
  if (missing.length) throw new Error(`cg-server is missing required environment variables: ${missing.join(', ')}`);

  const listen = env.CG_LISTEN?.trim() || '0.0.0.0:7400';
  const m = /^(.+):(\d{1,5})$/.exec(listen);
  const port = m ? Number(m[2]) : NaN;
  if (!m || port < 1 || port > 65535) throw new Error(`CG_LISTEN must be host:port (got "${listen}")`);

  return {
    databaseUrl: env.CG_DATABASE_URL!.trim(),
    snapshotDir: env.CG_SNAPSHOT_DIR!.trim(),
    oidcIssuer: env.CG_OIDC_ISSUER!.trim(),
    oidcAudience: env.CG_OIDC_AUDIENCE!.trim(),
    ...(env.CG_OIDC_DISCOVERY_URL?.trim() ? { oidcDiscoveryUrl: env.CG_OIDC_DISCOVERY_URL.trim().replace(/\/+$/, '') } : {}),
    host: m[1]!.replace(/^\[(.*)\]$/, '$1'),
    port,
    poolSize: positiveInt(env, 'CG_POOL_SIZE', 16),
    maxSnapshotBytes: positiveInt(env, 'CG_MAX_SNAPSHOT_BYTES', 1024 * 1024 * 1024),
    metricsPublic: env.CG_METRICS_PUBLIC?.trim().toLowerCase() === 'true',
  };
}

function log(rec: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), ...rec }) + '\n');
}

export async function main(): Promise<void> {
  const cfg = loadServerConfig();
  fs.mkdirSync(cfg.snapshotDir, { recursive: true });
  const registry = await PostgresServerRegistry.connect(cfg.databaseUrl, {
    onError: (err) => log({ level: 'error', msg: 'postgres pool error', error: err.message }),
  });
  const snapshots = new LocalDiskSnapshotStore(cfg.snapshotDir);
  const pool = new RepoPool(snapshots, cfg.poolSize);
  const verifier = new JwtVerifier({ issuer: cfg.oidcIssuer, audience: cfg.oidcAudience, discoveryBaseUrl: cfg.oidcDiscoveryUrl });
  const server = createApp({
    registry,
    snapshots,
    pool,
    verifier,
    policy: roleBasedPolicy,
    maxSnapshotBytes: cfg.maxSnapshotBytes,
    metricsPublic: cfg.metricsPublic,
    log,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => resolve());
  });
  log({ level: 'info', msg: 'cg-server listening', listen: `${cfg.host}:${cfg.port}`, issuer: cfg.oidcIssuer });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log({ level: 'info', msg: 'shutting down', signal });
    server.close(() => {
      pool.close();
      registry.close().finally(() => process.exit(0));
    });
    server.closeIdleConnections();
    // In-flight uploads get a bounded grace period.
    setTimeout(() => {
      server.closeAllConnections();
    }, 25_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (require.main === module) {
  main().catch((err) => {
    log({ level: 'fatal', msg: (err as Error).message });
    process.exit(1);
  });
}
