// SPDX-License-Identifier: MIT
/** Allowlisted dispatch of one remote GraphStore call onto a snapshot handle. */

import { GRAPH_STORE_METHODS } from '../db/driver';
import { REMOTE_EXTRA_METHODS } from '../remote/wire';
import type { SnapshotHandle } from './repo-pool';

export class MethodNotAllowedError extends Error {
  constructor(method: string) {
    super(`method not allowed: ${String(method).slice(0, 64)}`);
    this.name = 'MethodNotAllowedError';
  }
}

/** Read-only GraphStore surface: every method except setMetadata (snapshots are immutable). */
export const ALLOWED_STORE_METHODS: ReadonlySet<string> = new Set(
  GRAPH_STORE_METHODS.filter((m) => m !== 'setMetadata')
);
const EXTRA: ReadonlySet<string> = new Set(REMOTE_EXTRA_METHODS);

export async function dispatchQuery(
  h: SnapshotHandle,
  method: string,
  args: unknown[],
  projectNameTokens: string[] | undefined
): Promise<unknown> {
  if (typeof method !== 'string' || !(ALLOWED_STORE_METHODS.has(method) || EXTRA.has(method))) {
    throw new MethodNotAllowedError(method);
  }
  if (!Array.isArray(args)) args = [];
  if (method === 'getFileContents') {
    const paths = Array.isArray(args[0]) ? (args[0] as unknown[]).filter((p): p is string => typeof p === 'string') : [];
    return h.getFileContents(paths);
  }
  // Set + call in one synchronous stretch: SqliteStore's async wrappers run
  // QueryBuilder synchronously before their first await, so no other request
  // can interleave between the token swap and the query.
  h.queries.setProjectNameTokens(new Set((projectNameTokens ?? []).filter((t) => typeof t === 'string')));
  const fn = (h.store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
  return fn.apply(h.store, args);
}
