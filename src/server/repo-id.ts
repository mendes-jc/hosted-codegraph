// SPDX-License-Identifier: MIT
/**
 * Repo ids are `owner/name` style (e.g. `acme/payments-service`), travel as one
 * URL-encoded path segment, and are never used as filesystem paths (the
 * snapshot store hashes them). Still validated strictly at every entry point.
 */

const REPO_ID_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
export const MAX_REPO_ID_LENGTH = 128;

export function isValidRepoId(id: string): boolean {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_REPO_ID_LENGTH) return false;
  if (!REPO_ID_RE.test(id)) return false;
  return id.split('/').every((seg) => seg !== '.' && seg !== '..');
}
