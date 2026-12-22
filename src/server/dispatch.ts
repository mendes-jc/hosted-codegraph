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

/** Ceiling for any result-size argument coming off the wire. */
export const MAX_QUERY_LIMIT = 10_000;
/** method → positional index of its numeric `limit` argument. */
const POSITIONAL_LIMITS: Record<string, number> = {
  getDistinctNodeNames: 0,
  getNamesForSegment: 1,
  getNodesByNamePrefix: 1,
  getRoutingManifest: 0,
  getSegmentCoOccurrence: 2,
};
/** methods whose argument 1 is a SearchOptions-like object with limit/offset. */
const OPTIONS_AT_1 = new Set(['searchNodes', 'findNodesByExactName', 'findNodesByNameSubstring']);

function nonNegInt(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * Untrusted args → safe args. SQLite treats a negative LIMIT as "no limit", so
 * every top-level number is floored at 0, and every result-size limit is capped
 * at MAX_QUERY_LIMIT.
 */
export function clampArgs(method: string, args: unknown[]): unknown[] {
  const out = args.map((a) => (typeof a === 'number' ? nonNegInt(a) : a));
  const li = POSITIONAL_LIMITS[method];
  if (li !== undefined && typeof out[li] === 'number') out[li] = Math.min(out[li] as number, MAX_QUERY_LIMIT);
  if (OPTIONS_AT_1.has(method) && out[1] && typeof out[1] === 'object' && !Array.isArray(out[1])) {
    const o = { ...(out[1] as Record<string, unknown>) };
    if (typeof o.limit === 'number') o.limit = Math.min(nonNegInt(o.limit), MAX_QUERY_LIMIT);
    if (typeof o.offset === 'number') o.offset = nonNegInt(o.offset);
    out[1] = o;
  }
  return out;
}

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
  args = clampArgs(method, args);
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
