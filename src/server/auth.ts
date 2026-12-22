// SPDX-License-Identifier: MIT
/**
 * Keycloak (OIDC) access-token verification for cg-server, using only
 * node:crypto. RS256 only. Keys come from the realm's discovery `jwks_uri`,
 * are cached, and are refetched when a token names an unknown `kid` (key
 * rotation) — at most once per cool-down, so forged kids can't make us hammer
 * the IdP.
 */

import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'crypto';

export type Role = 'cg-reader' | 'cg-publisher' | 'cg-admin';

export interface Principal {
  sub: string;
  username: string;
  /** Expanded by implication: admin ⊃ publisher ⊃ reader. */
  roles: ReadonlySet<Role>;
}

export class AuthError extends Error {
  readonly code = 'unauthorized';
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

/** The identity provider (discovery/JWKS) can't be reached — a server-side outage (HTTP 503), not a login problem. */
export class AuthUnavailableError extends Error {
  readonly code = 'unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'AuthUnavailableError';
  }
}

export interface RepoAccessPolicy {
  canRead(p: Principal, repoId: string): boolean;
  canPublish(p: Principal, repoId: string): boolean;
  canAdmin(p: Principal): boolean;
}

/** v1 policy: roles only; every reader sees every repo. Per-repo rules plug in here later. */
export const roleBasedPolicy: RepoAccessPolicy = {
  canRead: (p) => p.roles.has('cg-reader'),
  canPublish: (p) => p.roles.has('cg-publisher'),
  canAdmin: (p) => p.roles.has('cg-admin'),
};

const ROLE_IMPLIES: Record<Role, Role[]> = {
  'cg-admin': ['cg-admin', 'cg-publisher', 'cg-reader'],
  'cg-publisher': ['cg-publisher', 'cg-reader'],
  'cg-reader': ['cg-reader'],
};

const KID_REFETCH_COOLDOWN_MS = 30_000;
/** Re-read the JWKS at least this often, so keys the IdP revoked stop verifying. */
const DEFAULT_JWKS_MAX_AGE_MS = 10 * 60_000;
/** After a failed key load, fail fast for this long instead of fetching per request. */
const DEFAULT_FAILURE_BACKOFF_MS = 5_000;
const FETCH_TIMEOUT_MS = 5_000;

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  [k: string]: unknown;
}

function decodePart(part: string, what: string): Record<string, unknown> {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf-8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new AuthError(`malformed token ${what}`);
}

function rolesFrom(claims: Record<string, unknown>, audience: string): Set<Role> {
  const raw: unknown[] = [];
  const realm = claims.realm_access as { roles?: unknown } | undefined;
  if (Array.isArray(realm?.roles)) raw.push(...realm!.roles);
  const res = (claims.resource_access as Record<string, { roles?: unknown }> | undefined)?.[audience];
  if (Array.isArray(res?.roles)) raw.push(...res!.roles);
  const out = new Set<Role>();
  for (const r of raw) {
    if (typeof r === 'string' && Object.hasOwn(ROLE_IMPLIES, r)) for (const x of ROLE_IMPLIES[r as Role]) out.add(x);
  }
  return out;
}

export class JwtVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly fetchImpl: typeof fetch;
  private readonly skewSec: number;
  private readonly maxAgeMs: number;
  private readonly backoffMs: number;
  private keys: Map<string, KeyObject> | null = null;
  private keysLoadedAt = 0;
  private loading: Promise<void> | null = null;
  private lastKidRefetch = 0;
  private readonly discoveryBase: string;
  private lastFailureAt = 0;
  private lastFailure = '';

  constructor(opts: {
    issuer: string;
    audience: string;
    /** Where to fetch discovery/JWKS when the server reaches the IdP by an internal URL
     *  (e.g. http://keycloak:8080/realms/x). Tokens must still carry `issuer`. */
    discoveryBaseUrl?: string;
    fetchImpl?: typeof fetch;
    clockSkewSec?: number;
    jwksMaxAgeMs?: number;
    failureBackoffMs?: number;
  }) {
    this.issuer = opts.issuer.replace(/\/+$/, '');
    this.discoveryBase = (opts.discoveryBaseUrl ?? opts.issuer).replace(/\/+$/, '');
    this.audience = opts.audience;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.skewSec = opts.clockSkewSec ?? 60;
    this.maxAgeMs = opts.jwksMaxAgeMs ?? DEFAULT_JWKS_MAX_AGE_MS;
    this.backoffMs = opts.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
  }

  private async getJson(url: string): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  private loadKeys(): Promise<void> {
    if (!this.loading) {
      this.loading = (async () => {
        const disc = await this.getJson(`${this.discoveryBase}/.well-known/openid-configuration`);
        if (typeof disc.issuer !== 'string' || disc.issuer.replace(/\/+$/, '') !== this.issuer) {
          throw new Error(`OIDC discovery issuer "${String(disc.issuer)}" does not match configured issuer "${this.issuer}"`);
        }
        if (typeof disc.jwks_uri !== 'string') throw new Error('OIDC discovery has no jwks_uri');
        const jwks = await this.getJson(disc.jwks_uri);
        const keys = new Map<string, KeyObject>();
        for (const k of (Array.isArray(jwks.keys) ? jwks.keys : []) as Jwk[]) {
          if (k.kty !== 'RSA' || !k.kid || (k.use && k.use !== 'sig') || (k.alg && k.alg !== 'RS256')) continue;
          try {
            keys.set(k.kid, createPublicKey({ key: k as never, format: 'jwk' }));
          } catch {
            /* skip unusable key */
          }
        }
        this.keys = keys;
        this.keysLoadedAt = Date.now();
      })().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  /** Load keys, honouring the failure back-off. With `keepStale`, a failed refresh keeps the old keys. */
  private async refresh(keepStale: boolean): Promise<void> {
    if (Date.now() - this.lastFailureAt < this.backoffMs) {
      if (keepStale && this.keys) return;
      throw new AuthUnavailableError(`identity provider unavailable: ${this.lastFailure}`);
    }
    try {
      await this.loadKeys();
    } catch (err) {
      this.lastFailureAt = Date.now();
      this.lastFailure = (err as Error).message;
      if (keepStale && this.keys) return;
      throw new AuthUnavailableError(`identity provider unavailable: ${this.lastFailure}`);
    }
  }

  private async keyFor(kid: string): Promise<KeyObject> {
    if (!this.keys) await this.refresh(false);
    else if (Date.now() - this.keysLoadedAt > this.maxAgeMs) await this.refresh(true);
    let k = this.keys!.get(kid);
    if (!k && Date.now() - this.lastKidRefetch >= KID_REFETCH_COOLDOWN_MS) {
      this.lastKidRefetch = Date.now();
      await this.refresh(true);
      k = this.keys!.get(kid);
    }
    if (k) return k;
    throw new AuthError('token signed with an unknown key');
  }

  async verify(token: string): Promise<Principal> {
    if (typeof token !== 'string' || token.length === 0) throw new AuthError('missing bearer token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new AuthError('malformed token');
    const [h, p, s] = parts as [string, string, string];
    const header = decodePart(h, 'header');
    if (header.alg !== 'RS256') throw new AuthError(`unsupported token algorithm "${String(header.alg).slice(0, 16)}" (RS256 required)`);
    if (typeof header.kid !== 'string') throw new AuthError('token has no key id');
    const key = await this.keyFor(header.kid);
    const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
    if (!ok) throw new AuthError('invalid token signature');

    const claims = decodePart(p, 'payload');
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + this.skewSec < now) throw new AuthError('token expired — log in again');
    if (typeof claims.nbf === 'number' && claims.nbf - this.skewSec > now) throw new AuthError('token not yet valid');
    if (typeof claims.iss !== 'string' || claims.iss.replace(/\/+$/, '') !== this.issuer) {
      throw new AuthError('token issued by an unexpected issuer');
    }
    if (claims.typ !== 'Bearer') throw new AuthError('not an access token (Keycloak typ must be "Bearer")');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.audience)) {
      throw new AuthError(
        `token audience does not include "${this.audience}". In Keycloak, add an audience mapper ` +
          `(Client scopes → dedicated scope → Add mapper → Audience, included client audience "${this.audience}") ` +
          `to the client your CLI/CI logs in with`
      );
    }
    if (typeof claims.sub !== 'string' || !claims.sub) throw new AuthError('token has no subject');
    return {
      sub: claims.sub,
      username: typeof claims.preferred_username === 'string' ? claims.preferred_username : claims.sub,
      roles: rolesFrom(claims, this.audience),
    };
  }
}
