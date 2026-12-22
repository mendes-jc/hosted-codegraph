// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { JwtVerifier, AuthError, roleBasedPolicy, type Principal } from '../src/server/auth';
import { startOidcFixture, TEST_AUDIENCE, type OidcFixture } from './helpers/oidc-fixture';

let idp: OidcFixture;

beforeAll(async () => {
  idp = await startOidcFixture();
});
afterAll(async () => {
  await idp.close();
});

function verifier(opts: Partial<ConstructorParameters<typeof JwtVerifier>[0]> = {}) {
  return new JwtVerifier({ issuer: idp.issuer, audience: TEST_AUDIENCE, ...opts });
}

async function authErr(p: Promise<unknown>): Promise<AuthError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AuthError);
    return e as AuthError;
  }
  throw new Error('expected AuthError');
}

describe('JwtVerifier', () => {
  it('valid token → principal with expanded roles', async () => {
    const p = await verifier().verify(idp.token({ realm_access: { roles: ['cg-publisher', 'offline_access'] } }));
    expect(p.sub).toBe('user-1');
    expect(p.username).toBe('alice');
    expect([...p.roles].sort()).toEqual(['cg-publisher', 'cg-reader']);
  });

  it('cg-admin implies publisher and reader', async () => {
    const p = await verifier().verify(idp.token({ realm_access: { roles: ['cg-admin'] } }));
    expect([...p.roles].sort()).toEqual(['cg-admin', 'cg-publisher', 'cg-reader']);
  });

  it('client role under resource_access[audience] is honoured', async () => {
    const p = await verifier().verify(
      idp.token({ realm_access: { roles: [] }, resource_access: { [TEST_AUDIENCE]: { roles: ['cg-publisher'] }, other: { roles: ['cg-admin'] } } })
    );
    expect([...p.roles].sort()).toEqual(['cg-publisher', 'cg-reader']);
  });

  it('expired token is rejected (beyond clock skew)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const e = await authErr(verifier().verify(idp.token({ exp: now - 120 })));
    expect(e.message).toMatch(/expired/);
    // within the 60s skew it is still accepted
    await verifier().verify(idp.token({ exp: now - 30 }));
  });

  it('wrong issuer, alg none, HS256, bad signature, malformed → rejected', async () => {
    await authErr(verifier().verify(idp.token({ iss: 'https://evil.example/realms/x' })));
    await authErr(verifier().verify(idp.token({}, { alg: 'none', unsigned: true })));
    await authErr(verifier().verify(idp.token({}, { alg: 'HS256' })));
    await authErr(verifier().verify(idp.token({}, { badSignature: true })));
    await authErr(verifier().verify('not.a.jwt.at.all'));
    await authErr(verifier().verify(''));
  });

  it('aud "account" only → message names expected audience and "audience mapper" (Review Focus 1)', async () => {
    const e = await authErr(verifier().verify(idp.token({ aud: 'account' })));
    expect(e.message).toContain(TEST_AUDIENCE);
    expect(e.message).toMatch(/audience mapper/i);
  });

  it('aud may be an array containing the audience', async () => {
    await verifier().verify(idp.token({ aud: ['account', TEST_AUDIENCE] }));
  });

  it('unknown kid triggers one JWKS refetch, then succeeds after rotation', async () => {
    const v = verifier();
    await v.verify(idp.token());
    const before = idp.jwksFetches();
    idp.rotate();
    await v.verify(idp.token());
    expect(idp.jwksFetches()).toBe(before + 1);
    // a forged kid does not cause another fetch within the cool-down
    await authErr(v.verify(idp.token({}, { kid: 'nope' })));
    expect(idp.jwksFetches()).toBe(before + 1);
  });

  it('error messages never contain the token string', async () => {
    const tok = idp.token({ aud: 'account' });
    const e = await authErr(verifier().verify(tok));
    expect(e.message).not.toContain(tok);
    expect(e.message).not.toContain(tok.split('.')[1]!);
  });
});

describe('roleBasedPolicy', () => {
  const p = (roles: string[]): Principal => ({ sub: 's', username: 'u', roles: new Set(roles) as Principal['roles'] });
  it('maps roles to read/publish/admin', () => {
    expect(roleBasedPolicy.canRead(p(['cg-reader']), 'acme/x')).toBe(true);
    expect(roleBasedPolicy.canPublish(p(['cg-reader']), 'acme/x')).toBe(false);
    expect(roleBasedPolicy.canPublish(p(['cg-reader', 'cg-publisher']), 'acme/x')).toBe(true);
    expect(roleBasedPolicy.canAdmin(p(['cg-reader', 'cg-publisher']))).toBe(false);
    expect(roleBasedPolicy.canAdmin(p(['cg-reader', 'cg-publisher', 'cg-admin']))).toBe(true);
    expect(roleBasedPolicy.canRead(p([]), 'acme/x')).toBe(false);
  });
});

describe('JwtVerifier review fixes', () => {
  it('role names that exist on Object.prototype are ignored, not a crash', async () => {
    const p = await verifier().verify(idp.token({ realm_access: { roles: ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'cg-reader'] } }));
    expect([...p.roles]).toEqual(['cg-reader']);
  });

  it('only access tokens (typ "Bearer") are accepted — ID and refresh tokens are rejected', async () => {
    const e = await authErr(verifier().verify(idp.token({ typ: 'ID' })));
    expect(e.message).toMatch(/access token/i);
    await authErr(verifier().verify(idp.token({ typ: 'Refresh' })));
    await authErr(verifier().verify(idp.token({ typ: undefined })));
  });

  it('cached keys expire: a key the IdP dropped stops verifying after jwksMaxAgeMs', async () => {
    const v = verifier({ jwksMaxAgeMs: 50 });
    const oldTok = idp.token();
    await v.verify(oldTok);
    idp.rotate(); // IdP no longer publishes the old key
    await new Promise((r) => setTimeout(r, 80));
    await authErr(v.verify(oldTok));
    await v.verify(idp.token()); // new key works
  });

  it('IdP outage → AuthUnavailableError (503), with a back-off instead of a fetch per request', async () => {
    const { AuthUnavailableError } = await import('../src/server/auth');
    let calls = 0;
    const deadFetch = (async () => {
      calls++;
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const v = verifier({ fetchImpl: deadFetch });
    for (let i = 0; i < 5; i++) {
      await expect(v.verify(idp.token())).rejects.toBeInstanceOf(AuthUnavailableError);
    }
    expect(calls).toBe(1);
  });

  it('discoveryBaseUrl: keys come from an internal URL while tokens keep the public issuer', async () => {
    const fetched: string[] = [];
    const internal = idp.issuer.replace('127.0.0.1', 'localhost');
    const v = new JwtVerifier({
      issuer: idp.issuer,
      audience: TEST_AUDIENCE,
      discoveryBaseUrl: internal,
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        fetched.push(String(u));
        return fetch(u, init);
      }) as typeof fetch,
    });
    const p = await v.verify(idp.token({}));
    expect(p.sub).toBe('user-1');
    expect(fetched[0]).toBe(`${internal}/.well-known/openid-configuration`);
  });
});
