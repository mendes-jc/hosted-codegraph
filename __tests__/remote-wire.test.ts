// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest';
import { encodeWire, decodeWire, REMOTE_EXTRA_METHODS } from '../src/remote/wire';
import { GRAPH_STORE_METHODS } from '../src/db/driver';

describe('wire codec', () => {
  it('round-trips Map<string, Node>, Map<string, Set<string>>, nested arrays, null and undefined-dropping', () => {
    const node = { id: 'function:abc', name: 'helper', kind: 'function', filePath: 'a.ts', startLine: 1, docstring: undefined };
    const value = {
      nodes: new Map([['function:abc', node], ['function:def', { ...node, id: 'function:def' }]]),
      grouped: new Map([['a.ts', new Set(['helper', 'main'])], ['b.ts', new Set<string>()]]),
      nested: [[1, [2, [3]]], null],
      missing: null,
      dropped: undefined,
    };
    const out = decodeWire<typeof value>(encodeWire(value));
    expect(out.nodes).toBeInstanceOf(Map);
    expect([...out.nodes.keys()]).toEqual(['function:abc', 'function:def']);
    expect(out.nodes.get('function:abc')).toEqual({ id: 'function:abc', name: 'helper', kind: 'function', filePath: 'a.ts', startLine: 1 });
    expect('docstring' in out.nodes.get('function:abc')!).toBe(false);
    expect(out.grouped.get('a.ts')).toEqual(new Set(['helper', 'main']));
    expect(out.grouped.get('b.ts')).toEqual(new Set());
    expect(out.nested).toEqual([[1, [2, [3]]], null]);
    expect(out.missing).toBeNull();
    expect('dropped' in out).toBe(false);
  });

  it('escapes a user object that has a $map key', () => {
    const value = { a: { $map: 1 }, b: { $set: [1], $obj: 'x' }, c: [{ $obj: { y: 2 } }] };
    expect(decodeWire(encodeWire(value))).toEqual(value);
  });

  it('round-trips non-string Map keys and Maps nested in arrays and Sets', () => {
    const value = [new Map<unknown, unknown>([[1, 'a'], [null, new Set([new Map([['k', [1]]])])]])];
    expect(decodeWire(encodeWire(value))).toEqual(value);
  });

  it('keeps an own "__proto__" data key (e.g. from JSON-parsed node metadata) without touching the prototype', () => {
    const value = JSON.parse('{"__proto__":{"x":1},"a":2}');
    const out = decodeWire<Record<string, unknown>>(encodeWire({ meta: value }));
    const meta = out.meta as Record<string, unknown>;
    expect(Object.keys(meta)).toEqual(['__proto__', 'a']);
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(meta, '__proto__')?.value).toEqual({ x: 1 });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('round-trips top-level Map and Set and plain scalars', () => {
    expect(decodeWire(encodeWire(new Map([['k', 1]])))).toEqual(new Map([['k', 1]]));
    expect(decodeWire(encodeWire(new Set([1, 2])))).toEqual(new Set([1, 2]));
    expect(decodeWire(encodeWire('s'))).toBe('s');
    expect(decodeWire(encodeWire(null))).toBeNull();
  });
});

describe('method lists', () => {
  it('GRAPH_STORE_METHODS covers the GraphStoreMethodName union exactly (runtime half; type half is enforced in driver.ts)', () => {
    expect(new Set(GRAPH_STORE_METHODS).size).toBe(GRAPH_STORE_METHODS.length);
    expect(GRAPH_STORE_METHODS.length).toBe(34);
    expect(GRAPH_STORE_METHODS).toContain('getEdgesForNodes');
  });

  it('REMOTE_EXTRA_METHODS is exactly getFileContents', () => {
    expect([...REMOTE_EXTRA_METHODS]).toEqual(['getFileContents']);
  });
  it('undefined array slots round-trip as undefined (positional optional args), not null', () => {
    const back = decodeWire<unknown[]>(encodeWire(['id', undefined, 'prov', undefined]));
    expect(back).toEqual(['id', undefined, 'prov', undefined]);
    expect(back[1]).toBeUndefined();
    expect(back).toHaveLength(4);
    // user data that looks like the tag is escaped like the other tags
    expect(decodeWire(encodeWire([{ $undef: 1 }]))).toEqual([{ $undef: 1 }]);
  });
});
