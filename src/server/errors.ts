// SPDX-License-Identifier: MIT
/** Typed HTTP errors for cg-server. Body is always { "error": { "code", "message" } }. */

import type * as http from 'http';

export const ERROR_STATUS = {
  bad_request: 400,
  method_not_allowed: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  repo_not_found: 404,
  version_conflict: 409,
  payload_too_large: 413,
  snapshot_invalid: 422,
  internal: 500,
  unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class ServerHttpError extends Error {
  readonly status: number;
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'ServerHttpError';
    this.status = ERROR_STATUS[code];
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

export function sendError(res: http.ServerResponse, err: ServerHttpError): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendJson(res, err.status, { error: { code: err.code, message: err.message } }, err.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
}
