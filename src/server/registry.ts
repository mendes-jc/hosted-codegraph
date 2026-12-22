// SPDX-License-Identifier: MIT
/**
 * cg-server registry: which repos exist and which snapshot version is current.
 * The version pointer only moves by compare-and-set (`advance`), so two
 * publishers racing on one repo can never silently overwrite each other.
 */

export interface ServerRepoRow {
  repoId: string;
  currentVersion: string;
  headSha: string | null;
  languages: string[];
  extractorVersion: string | null;
  schemaVersion: number;
  sizeBytes: number;
  /** ISO-8601 */
  updatedAt: string;
}

export type SnapshotMeta = Omit<ServerRepoRow, 'repoId' | 'currentVersion' | 'updatedAt'> & { version: string };

export interface ServerRegistry {
  /** Ordered by repoId. */
  listRepos(): Promise<ServerRepoRow[]>;
  getRepo(repoId: string): Promise<ServerRepoRow | null>;
  /** CAS: `expected` null = the repo must not exist yet. Returns the version it replaced, or 'conflict'. */
  advance(repoId: string, expected: string | null, next: SnapshotMeta): Promise<{ previous: string | null } | 'conflict'>;
  /** Newest first. */
  listVersions(repoId: string): Promise<string[]>;
  forgetVersions(repoId: string, versions: string[]): Promise<void>;
  /** Removes the repo; returns all its versions so their snapshots can be deleted. */
  dropRepo(repoId: string): Promise<string[]>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** In-process registry for tests and single-process development. */
export class MemoryServerRegistry implements ServerRegistry {
  private readonly repos = new Map<string, ServerRepoRow>();
  /** repoId → versions, oldest first */
  private readonly versions = new Map<string, string[]>();

  async listRepos(): Promise<ServerRepoRow[]> {
    return [...this.repos.values()].sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0)).map((r) => ({ ...r, languages: [...r.languages] }));
  }

  async getRepo(repoId: string): Promise<ServerRepoRow | null> {
    const r = this.repos.get(repoId);
    return r ? { ...r, languages: [...r.languages] } : null;
  }

  async advance(repoId: string, expected: string | null, next: SnapshotMeta): Promise<{ previous: string | null } | 'conflict'> {
    const cur = this.repos.get(repoId);
    if ((cur?.currentVersion ?? null) !== expected) return 'conflict';
    const { version, ...rest } = next;
    this.repos.set(repoId, {
      repoId,
      currentVersion: version,
      ...rest,
      languages: [...rest.languages],
      updatedAt: new Date().toISOString(),
    });
    const list = this.versions.get(repoId) ?? [];
    list.push(version);
    this.versions.set(repoId, list);
    return { previous: cur?.currentVersion ?? null };
  }

  async listVersions(repoId: string): Promise<string[]> {
    return [...(this.versions.get(repoId) ?? [])].reverse();
  }

  async forgetVersions(repoId: string, versions: string[]): Promise<void> {
    const drop = new Set(versions);
    const list = this.versions.get(repoId);
    if (list) this.versions.set(repoId, list.filter((v) => !drop.has(v)));
  }

  async dropRepo(repoId: string): Promise<string[]> {
    const all = this.versions.get(repoId) ?? [];
    this.repos.delete(repoId);
    this.versions.delete(repoId);
    return [...all];
  }

  async ping(): Promise<void> {}
  async close(): Promise<void> {}
}
