// SPDX-License-Identifier: MIT
/**
 * GraphStore over a cg-server: every read method becomes one query RPC against
 * the repo's current snapshot. Wrap it in BatchingStore exactly like the
 * Spanner store, so per-request memoization and batching apply unchanged.
 */

import { GRAPH_STORE_METHODS, type GraphStore } from '../db/driver';
import type { ServerClient } from './server-client';

// Declaration merging: the read methods are installed on the prototype below.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface HttpStore extends GraphStore {}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class HttpStore {
  private projectNameTokens = new Set<string>();

  constructor(readonly client: ServerClient, readonly repoId: string) {}

  /** Same contract as QueryBuilder/SpannerStore: affects searchNodes ranking. */
  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = new Set(tokens);
  }

  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    return this.client.query<Map<string, string>>(this.repoId, 'getFileContents', [[...paths]]);
  }

  async setMetadata(_key: string, _value: string): Promise<void> {
    throw new Error(`the graph for ${this.repoId} on ${this.client.label} is read-only; publish a new snapshot instead`);
  }

  async close(): Promise<void> {
    /* stateless: nothing to release */
  }
}

for (const m of GRAPH_STORE_METHODS) {
  if (m === 'setMetadata') continue;
  Object.defineProperty(HttpStore.prototype, m, {
    value: function (this: HttpStore, ...args: unknown[]) {
      return this.client.query(this.repoId, m, args, [...this.getProjectNameTokens()]);
    },
    writable: true,
    configurable: true,
  });
}
