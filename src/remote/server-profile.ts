// SPDX-License-Identifier: MIT
/**
 * Where this machine's self-hosted cg-server is, and how to log in to it.
 * Env (CI) wins over the machine config written by `spannercg connect --server`.
 * A client secret is accepted ONLY from env and is never written to disk.
 */

import { readGlobalConfig, writeGlobalConfig } from '../setup/global-config';

export interface ServerProfile {
  url: string;
  issuer: string;
  clientId: string;
  /** CI service accounts only (client-credentials grant). */
  clientSecret?: string;
}

function trimSlash(s: string): string {
  return s.trim().replace(/\/+$/, '');
}

export function resolveServerProfile(env: NodeJS.ProcessEnv = process.env): ServerProfile | null {
  const url = env.SPANNERCG_SERVER_URL?.trim();
  if (url) {
    const issuer = env.SPANNERCG_OIDC_ISSUER?.trim();
    const clientId = env.SPANNERCG_OIDC_CLIENT_ID?.trim();
    const missing = [!issuer && 'SPANNERCG_OIDC_ISSUER', !clientId && 'SPANNERCG_OIDC_CLIENT_ID'].filter(Boolean);
    if (missing.length) throw new Error(`SPANNERCG_SERVER_URL is set but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not`);
    const secret = env.SPANNERCG_OIDC_CLIENT_SECRET?.trim();
    return { url: trimSlash(url), issuer: trimSlash(issuer!), clientId: clientId!, ...(secret ? { clientSecret: secret } : {}) };
  }
  const block = readGlobalConfig(env).server;
  if (!block) return null;
  return { url: trimSlash(block.url), issuer: trimSlash(block.issuer), clientId: block.clientId };
}

export function writeServerProfile(p: Omit<ServerProfile, 'clientSecret'>, env: NodeJS.ProcessEnv = process.env): string {
  return writeGlobalConfig({ server: { url: trimSlash(p.url), issuer: trimSlash(p.issuer), clientId: p.clientId } }, env);
}
