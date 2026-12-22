// SPDX-License-Identifier: MIT
/**
 * A fake Keycloak for tests: serves OIDC discovery + JWKS, signs RS256 tokens,
 * and (optionally) implements the device-code and token endpoints.
 */
import * as http from 'http';
import { generateKeyPairSync, sign, randomUUID, type KeyObject } from 'crypto';
import type { AddressInfo } from 'net';

export interface OidcFixture {
  issuer: string;
  /** Sign a token; claims override the defaults (iss, aud, sub, exp, realm_access). */
  token(claims?: Record<string, unknown>, opts?: { kid?: string; alg?: string; unsigned?: boolean; badSignature?: boolean }): string;
  /** Replace the signing key (new kid); the JWKS serves only the new key afterwards. */
  rotate(): void;
  jwksFetches(): number;
  /** Handlers for /protocol/openid-connect/* (device + token endpoints), settable per test. */
  setHandler(path: string, fn: (body: URLSearchParams, res: http.ServerResponse) => void): void;
  close(): Promise<void>;
}

export const TEST_AUDIENCE = 'spannercg';

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

export async function startOidcFixture(): Promise<OidcFixture> {
  let key: { kid: string; priv: KeyObject; pub: KeyObject };
  const newKey = () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    key = { kid: randomUUID(), priv: privateKey, pub: publicKey };
  };
  newKey();
  let fetches = 0;
  const handlers = new Map<string, (body: URLSearchParams, res: http.ServerResponse) => void>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          issuer,
          jwks_uri: `${issuer}/protocol/openid-connect/certs`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          device_authorization_endpoint: `${issuer}/protocol/openid-connect/auth/device`,
        })
      );
      return;
    }
    if (url.pathname.endsWith('/protocol/openid-connect/certs')) {
      fetches++;
      const jwk = key.pub.export({ format: 'jwk' }) as Record<string, string>;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [{ ...jwk, kid: key.kid, alg: 'RS256', use: 'sig' }] }));
      return;
    }
    const h = [...handlers.entries()].find(([p]) => url.pathname.endsWith(p));
    if (h) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => h[1](new URLSearchParams(body), res));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/spannercg`;

  return {
    issuer,
    token(claims = {}, opts = {}) {
      const now = Math.floor(Date.now() / 1000);
      const header = { alg: opts.alg ?? 'RS256', typ: 'JWT', kid: opts.kid ?? key.kid };
      const payload = {
        iss: issuer,
        typ: 'Bearer',
        aud: TEST_AUDIENCE,
        sub: 'user-1',
        preferred_username: 'alice',
        iat: now,
        exp: now + 300,
        realm_access: { roles: ['cg-reader'] },
        ...claims,
      };
      const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
      if (opts.unsigned) return `${input}.`;
      let sig = sign('RSA-SHA256', Buffer.from(input), key.priv);
      if (opts.badSignature) sig = Buffer.from(sig.map((b, i) => (i === 0 ? b ^ 0xff : b)));
      return `${input}.${b64url(sig)}`;
    },
    rotate: newKey,
    jwksFetches: () => fetches,
    setHandler: (p, fn) => handlers.set(p, fn),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
