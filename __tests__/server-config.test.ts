// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest';
import { loadServerConfig } from '../src/server/main';

const REQUIRED = {
  CG_DATABASE_URL: 'postgres://cg:pw@db:5432/cg',
  CG_SNAPSHOT_DIR: '/data/snapshots',
  CG_OIDC_ISSUER: 'https://sso.example.com/realms/eng',
  CG_OIDC_AUDIENCE: 'spannercg',
};

describe('loadServerConfig', () => {
  it('missing env lists all missing vars in one error', () => {
    let msg = '';
    try {
      loadServerConfig({ CG_SNAPSHOT_DIR: '/data' });
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).toContain('CG_DATABASE_URL');
    expect(msg).toContain('CG_OIDC_ISSUER');
    expect(msg).toContain('CG_OIDC_AUDIENCE');
    expect(msg).not.toContain('CG_SNAPSHOT_DIR');
  });

  it('defaults: listen 0.0.0.0:7400, pool 16, max 1 GiB, metrics private', () => {
    const c = loadServerConfig(REQUIRED);
    expect(c).toMatchObject({
      databaseUrl: REQUIRED.CG_DATABASE_URL,
      snapshotDir: REQUIRED.CG_SNAPSHOT_DIR,
      oidcIssuer: REQUIRED.CG_OIDC_ISSUER,
      oidcAudience: 'spannercg',
      host: '0.0.0.0',
      port: 7400,
      poolSize: 16,
      maxSnapshotBytes: 1073741824,
      metricsPublic: false,
    });
  });

  it('overrides are parsed; bad numbers are rejected by name', () => {
    const c = loadServerConfig({ ...REQUIRED, CG_LISTEN: '127.0.0.1:9000', CG_POOL_SIZE: '4', CG_MAX_SNAPSHOT_BYTES: '1048576', CG_METRICS_PUBLIC: 'true' });
    expect(c).toMatchObject({ host: '127.0.0.1', port: 9000, poolSize: 4, maxSnapshotBytes: 1048576, metricsPublic: true });
    expect(() => loadServerConfig({ ...REQUIRED, CG_POOL_SIZE: 'zero' })).toThrow(/CG_POOL_SIZE/);
    expect(() => loadServerConfig({ ...REQUIRED, CG_LISTEN: 'nonsense' })).toThrow(/CG_LISTEN/);
  });

  it('CG_OIDC_DISCOVERY_URL is optional and passed through', () => {
    expect(loadServerConfig(REQUIRED).oidcDiscoveryUrl).toBeUndefined();
    expect(loadServerConfig({ ...REQUIRED, CG_OIDC_DISCOVERY_URL: 'http://keycloak:8080/realms/eng/' }).oidcDiscoveryUrl).toBe('http://keycloak:8080/realms/eng');
  });
});
