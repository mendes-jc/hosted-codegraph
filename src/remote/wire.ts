// SPDX-License-Identifier: MIT
/**
 * JSON wire codec for cg-server <-> HttpStore. GraphStore results carry Maps
 * and Sets (e.g. getNodesByIds -> Map<string, Node>), which plain JSON loses.
 * Encoding (recursive, order-preserving):
 *   Map  -> {"$map": [[k, v], ...]}
 *   Set  -> {"$set": [v, ...]}
 *   undefined array slot -> {"$undef": 1}   (optional positional args stay undefined, not null)
 *   a plain object that itself has a "$map", "$set", "$undef" or "$obj" key
 *        -> {"$obj": {...}}   (escape, so user data never decodes as a tag)
 * Undefined object fields are dropped, exactly as JSON.stringify does.
 */

/** Methods served remotely beyond the GraphStore interface. */
export const REMOTE_EXTRA_METHODS = ['getFileContents'] as const;
export type RemoteExtraMethod = (typeof REMOTE_EXTRA_METHODS)[number];

const TAGS = ['$map', '$set', '$undef', '$obj'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Own-property assignment that is safe for a "__proto__" data key (plain
 *  `out[k] = v` would set the prototype instead of storing the key). */
function put(out: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
}

function toWire(value: unknown): unknown {
  if (value instanceof Map) {
    return { $map: [...value.entries()].map(([k, v]) => [toWire(k), toWire(v)]) };
  }
  if (value instanceof Set) {
    return { $set: [...value].map(toWire) };
  }
  if (Array.isArray(value)) {
    return value.map((v) => (v === undefined ? { $undef: 1 } : toWire(v)));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      put(out, k, toWire(v));
    }
    return Object.keys(out).some((k) => TAGS.includes(k)) ? { $obj: out } : out;
  }
  return value;
}

function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWire);
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1) {
      if (keys[0] === '$map' && Array.isArray(value.$map)) {
        return new Map((value.$map as unknown[][]).map(([k, v]) => [fromWire(k), fromWire(v)]));
      }
      if (keys[0] === '$set' && Array.isArray(value.$set)) {
        return new Set((value.$set as unknown[]).map(fromWire));
      }
      if (keys[0] === '$undef' && value.$undef === 1) return undefined;
      if (keys[0] === '$obj' && isPlainObject(value.$obj)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value.$obj)) put(out, k, fromWire(v));
        return out;
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) put(out, k, fromWire(v));
    return out;
  }
  return value;
}

export function encodeWire(value: unknown): string {
  return JSON.stringify(toWire(value));
}

export function decodeWire<T>(text: string): T {
  return fromWire(JSON.parse(text)) as T;
}
