import { describe, it, expect, vi } from 'vitest';
import { serialize, deserialize } from '../src/serialization/index.js';

describe('bigint serialization', () => {
  it('round-trips zero', () => {
    expect(deserialize(serialize(0n))).toBe(0n);
  });

  it('round-trips positive bigint', () => {
    expect(deserialize(serialize(100000n))).toBe(100000n);
  });

  it('round-trips negative bigint', () => {
    expect(deserialize(serialize(-42n))).toBe(-42n);
  });

  it('round-trips very large bigint (18-decimal wei range)', () => {
    const wei = 123456789012345678901234567890n;
    expect(deserialize(serialize(wei))).toBe(wei);
  });

  it('encodes as tagged value with string value', () => {
    expect(serialize(100n)).toEqual({ __type: 'bigint', value: '100' });
  });
});

describe('Date serialization', () => {
  it('round-trips current date preserving the instant', () => {
    const now = new Date();
    const restored = deserialize(serialize(now)) as Date;
    expect(restored).toBeInstanceOf(Date);
    expect(restored.getTime()).toBe(now.getTime());
  });

  it('round-trips epoch (0)', () => {
    expect((deserialize(serialize(new Date(0))) as Date).getTime()).toBe(0);
  });

  it('encodes as tagged value with ISO 8601 string', () => {
    const d = new Date('2026-05-25T10:00:00Z');
    expect(serialize(d)).toEqual({
      __type: 'date',
      value: '2026-05-25T10:00:00.000Z',
    });
  });

  it('throws on invalid Date input', () => {
    expect(() => serialize(new Date('not-a-date'))).toThrow(RangeError);
  });

  it('throws on a malformed date value when deserializing a backup', () => {
    expect(() => deserialize({ __type: 'date', value: 'not-a-date' })).toThrow(RangeError);
  });
});

describe('bigint deserialization (corrupt input)', () => {
  it('throws on a malformed bigint value when deserializing a backup', () => {
    expect(() => deserialize({ __type: 'bigint', value: '7.2' })).toThrow(SyntaxError);
  });
});

describe('nested round-trips', () => {
  it('round-trips bigint inside an object', () => {
    const data = { mint_fee: 100000n, name: 'pool' };
    expect(deserialize(serialize(data))).toEqual(data);
  });

  it('round-trips bigint and Date inside an array', () => {
    const data = [100n, new Date('2026-01-01T00:00:00Z')];
    const restored = deserialize(serialize(data)) as [bigint, Date];
    expect(restored[0]).toBe(100n);
    expect(restored[1].toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('round-trips a Fate-shaped TokenDetails fixture', () => {
    const token = {
      id: '0xabc:bull',
      mint_fee: 1000n,
      burn_fee: 2000n,
      creator_fee: 500n,
      treasury_fee: 100n,
      updatedAt: 1716624000000,
    };
    expect(deserialize(serialize(token))).toEqual(token);
  });

  it('preserves Uint8Array alongside bigint (no regression on #11)', () => {
    const data = { bytes: new Uint8Array([1, 2, 3]), n: 42n };
    const restored = deserialize(serialize(data)) as typeof data;
    expect(restored.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(restored.n).toBe(42n);
  });

  it('recurses into null-prototype object inputs (isPlainObject fix)', () => {
    // `serialize` emits records via `Object.create(null)`; `deserialize` must
    // still recurse into them and decode nested tags. Without the fix,
    // `isPlainObject` rejects the null-proto object and the tag stays encoded.
    const nullProto: Record<string, unknown> = Object.create(null);
    nullProto['n'] = { __type: 'bigint', value: '7' };
    const restored = deserialize(nullProto) as { n: bigint };
    expect(restored.n).toBe(7n);
  });
});

describe('forward compatibility', () => {
  it('returns an unknown tag unchanged and warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unknown = { __type: 'future-type', value: 'x' };
    expect(deserialize(unknown)).toEqual(unknown);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('treats a tagged-like object missing its value field as a plain object', () => {
    const taggedLike: Record<string, unknown> = { __type: 'bigint' };
    expect(deserialize(taggedLike)).toEqual(taggedLike);
  });

  it('recurses into user objects with an unknown tag and a non-string value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const record = { __type: 'note', value: { at: new Date('2026-01-01T00:00:00Z') } };
    const restored = deserialize(serialize(record)) as typeof record;
    expect(restored.value.at).toBeInstanceOf(Date);
    expect(restored.value.at).toEqual(record.value.at);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('user records with a __type key', () => {
  const roundTrip = (value: unknown) => deserialize(JSON.parse(JSON.stringify(serialize(value))));

  it.each([
    { __type: 'map', value: [['a', 1]] },
    { __type: 'set', value: 'not an array' },
    { __type: 'date', value: '2026-01-01' },
    { __type: 'object', value: { nested: true } },
    { __type: 'u8' },
  ])('round-trips %j unchanged', (record) => {
    expect(roundTrip(record)).toEqual(record);
  });

  it('still decodes tagged values nested inside an escaped record', () => {
    const record = { __type: 'event', value: 5n, at: new Date('2026-01-01T00:00:00Z') };
    expect(roundTrip(record)).toEqual(record);
  });

  it('throws on a malformed escape envelope', () => {
    expect(() => deserialize({ __type: 'object', value: ['x'] })).toThrow(TypeError);
  });
});

describe('Set and Map serialization', () => {
  it('round-trips a Set with nested tagged values', () => {
    const data = new Set<unknown>([1, 'two', 3n, new Date('2026-01-01T00:00:00Z')]);
    const restored = deserialize(serialize(data)) as Set<unknown>;
    expect(restored).toBeInstanceOf(Set);
    expect([...restored]).toEqual([...data]);
  });

  it('round-trips a Map with non-string keys and nested Sets', () => {
    const data = new Map<unknown, unknown>([
      ['a', 1],
      [2n, new Set([1, 2, 3])],
      [new Date('2026-01-01T00:00:00Z'), 'dated'],
    ]);
    const restored = deserialize(serialize(data)) as Map<unknown, unknown>;
    expect(restored).toBeInstanceOf(Map);
    expect([...restored]).toEqual([...data]);
  });

  it('survives a JSON round-trip inside a record', () => {
    const record = { tags: new Set(['x', 'y']), index: new Map([['k', 1n]]) };
    const restored = deserialize(JSON.parse(JSON.stringify(serialize(record)))) as typeof record;
    expect(restored.tags).toEqual(record.tags);
    expect(restored.index).toEqual(record.index);
  });

  it('throws on a malformed Set or Map payload', () => {
    expect(() => deserialize({ __type: 'set', value: { not: 'an array' } })).toThrow(TypeError);
    expect(() => deserialize({ __type: 'map', value: [['only-key']] })).toThrow(TypeError);
  });
});

describe('binary serialization', () => {
  it('round-trips an ArrayBuffer', () => {
    const buffer = new Uint16Array([1, 2, 3]).buffer;
    const restored = deserialize(serialize(buffer)) as ArrayBuffer;
    expect(restored).toBeInstanceOf(ArrayBuffer);
    expect(new Uint16Array(restored)).toEqual(new Uint16Array([1, 2, 3]));
  });

  it('round-trips typed arrays and DataView', () => {
    const data = {
      f32: new Float32Array([1.5, 2.5]),
      u16: new Uint16Array([1, 2, 3]),
      i8: new Int8Array([-1, 0, 1]),
      big: new BigInt64Array([-1n, 2n ** 62n]),
      view: new DataView(new Uint8Array([9, 8, 7]).buffer),
    };
    const restored = deserialize(serialize(data)) as typeof data;
    expect(restored.f32).toEqual(data.f32);
    expect(restored.u16).toEqual(data.u16);
    expect(restored.i8).toEqual(data.i8);
    expect(restored.big).toEqual(data.big);
    expect(restored.view).toBeInstanceOf(DataView);
    expect(restored.view.getUint8(2)).toBe(7);
  });

  it('keeps only the bytes of a view into a larger buffer', () => {
    const view = new Uint16Array(new Uint16Array([10, 20, 30, 40]).buffer, 2, 2);
    const restored = deserialize(serialize(view)) as Uint16Array;
    expect(restored).toEqual(new Uint16Array([20, 30]));
    expect(restored.buffer.byteLength).toBe(4);
  });

  it('records the base type name for typed array subclasses', () => {
    class Samples extends Float64Array {}
    const tagged = serialize(new Samples([0.5])) as { value: { type: string } };
    expect(tagged.value.type).toBe('Float64Array');
    expect(deserialize(tagged)).toEqual(new Float64Array([0.5]));
  });

  it('never constructs a non-allowlisted global named in the backup', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const restored = deserialize({
      __type: 'typed_array',
      value: { type: 'Function', data: 'AQI=' },
    });
    expect(restored).toBeInstanceOf(ArrayBuffer);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('throws on a malformed typed array payload', () => {
    expect(() => deserialize({ __type: 'typed_array', value: { type: 'Int8Array' } })).toThrow(
      TypeError,
    );
  });
});

describe('RegExp serialization', () => {
  it('round-trips source and flags', () => {
    const restored = deserialize(serialize(/hel+o\//gi)) as RegExp;
    expect(restored).toBeInstanceOf(RegExp);
    expect(restored.source).toBe('hel+o\\/');
    expect(restored.flags).toBe('gi');
  });

  it('throws on a malformed payload', () => {
    expect(() => deserialize({ __type: 'regex', value: { source: 'a' } })).toThrow(TypeError);
  });
});

describe('special number serialization', () => {
  it.each([NaN, Infinity, -Infinity, -0])('round-trips %s', (number) => {
    expect(Object.is(deserialize(serialize(number)), number)).toBe(true);
  });

  it('encodes as tagged value with string value', () => {
    expect(serialize(-Infinity)).toEqual({ __type: 'number', value: '-Infinity' });
    expect(serialize(-0)).toEqual({ __type: 'number', value: '-0' });
  });

  it('leaves finite numbers and 0 unchanged', () => {
    expect(serialize(0)).toBe(0);
    expect(serialize(-1.5)).toBe(-1.5);
    expect(serialize(Number.MAX_VALUE)).toBe(Number.MAX_VALUE);
  });

  it('survives a JSON round-trip inside a record', () => {
    const record = { ratio: NaN, limits: [-Infinity, Infinity], offset: -0 };
    const restored = deserialize(JSON.parse(JSON.stringify(serialize(record)))) as typeof record;
    expect(restored.ratio).toBeNaN();
    expect(restored.limits).toEqual([-Infinity, Infinity]);
    expect(Object.is(restored.offset, -0)).toBe(true);
  });

  it('throws on a malformed payload', () => {
    expect(() => deserialize({ __type: 'number', value: '12' })).toThrow(TypeError);
  });
});

describe('cyclic and shared-reference serialization', () => {
  const jsonRoundTrip = (value: unknown) =>
    deserialize(JSON.parse(JSON.stringify(serialize(value))));

  it('round-trips a self-containing Array', () => {
    const arr: unknown[] = [1, 'two'];
    arr.push(arr);

    const direct = deserialize(serialize(arr)) as unknown[];
    expect(direct[0]).toBe(1);
    expect(direct[1]).toBe('two');
    expect(direct[2]).toBe(direct);

    const viaJson = jsonRoundTrip(arr) as unknown[];
    expect(viaJson[0]).toBe(1);
    expect(viaJson[2]).toBe(viaJson);
  });

  it('round-trips self-containing and mutually cyclic plain objects', () => {
    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b', partner: a };
    a['self'] = a;
    a['partner'] = b;

    const restored = jsonRoundTrip(a) as Record<string, unknown>;
    expect(restored['name']).toBe('a');
    expect(restored['self']).toBe(restored);
    const restoredB = restored['partner'] as Record<string, unknown>;
    expect(restoredB['name']).toBe('b');
    expect(restoredB['partner']).toBe(restored);
  });

  it('round-trips a cyclic plain object that has its own __type key', () => {
    const node: Record<string, unknown> = { __type: 'custom-node', value: 42n };
    node['self'] = node;

    const restored = jsonRoundTrip(node) as Record<string, unknown>;
    expect(restored['__type']).toBe('custom-node');
    expect(restored['value']).toBe(42n);
    expect(restored['self']).toBe(restored);
  });

  it('round-trips a self-containing Set', () => {
    const set = new Set<unknown>(['alpha']);
    set.add(set);

    const restored = jsonRoundTrip(set) as Set<unknown>;
    expect(restored).toBeInstanceOf(Set);
    expect(restored.size).toBe(2);
    expect(restored.has('alpha')).toBe(true);
    expect(restored.has(restored)).toBe(true);
  });

  it('round-trips a self-containing Map (key and value)', () => {
    const map = new Map<unknown, unknown>();
    map.set(map, map);
    map.set('self', map);

    const restored = jsonRoundTrip(map) as Map<unknown, unknown>;
    expect(restored).toBeInstanceOf(Map);
    expect(restored.size).toBe(2);
    expect(restored.get(restored)).toBe(restored);
    expect(restored.get('self')).toBe(restored);
  });

  it('preserves identity of shared containers across Map keys, values, Sets, Arrays, and objects', () => {
    const sharedObj = { label: 'shared', amount: 5n };
    const sharedArr = [10, 20];
    const sharedSet = new Set(['x']);
    const sharedMap = new Map<unknown, unknown>([[sharedObj, sharedObj]]);

    const root = {
      firstRef: sharedObj,
      secondRef: sharedObj,
      arrA: sharedArr,
      arrB: sharedArr,
      setA: sharedSet,
      setB: sharedSet,
      mapA: sharedMap,
      mapB: sharedMap,
      listWithObj: [sharedObj],
      setWithObj: new Set([sharedObj]),
    };

    const restored = jsonRoundTrip(root) as typeof root;
    expect(restored.firstRef).toBe(restored.secondRef);
    expect(restored.arrA).toBe(restored.arrB);
    expect(restored.setA).toBe(restored.setB);
    expect(restored.mapA).toBe(restored.mapB);

    const [entry] = [...restored.mapA.entries()];
    expect(entry![0]).toBe(restored.firstRef);
    expect(entry![1]).toBe(restored.firstRef);
    expect(restored.listWithObj[0]).toBe(restored.firstRef);
    expect(restored.setWithObj.has(restored.firstRef)).toBe(true);
  });

  it('keeps prototype-pollution defense intact for cyclic objects with __proto__ keys', () => {
    const maliciousJson =
      '{"__type":"def","value":{"id":0,"target":{"__proto__":{"polluted":true},"self":{"__type":"ref","value":0}}}}';

    const restored = deserialize(JSON.parse(maliciousJson)) as Record<string, unknown>;
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(restored)).toBeNull();
    expect(restored['self']).toBe(restored);
    expect((restored['__proto__'] as Record<string, unknown>)['polluted']).toBe(true);
  });

  it('rejects invalid, unresolved, forward, or duplicate reference payloads', () => {
    // Unresolved reference
    expect(() => deserialize({ __type: 'ref', value: 0 })).toThrow(TypeError);
    // Invalid reference IDs
    expect(() => deserialize({ __type: 'ref', value: '0' })).toThrow(TypeError);
    expect(() => deserialize({ __type: 'ref', value: -1 })).toThrow(TypeError);
    expect(() => deserialize({ __type: 'ref', value: 1.5 })).toThrow(TypeError);
    // Forward reference (ref appears before def)
    expect(() =>
      deserialize([
        { __type: 'ref', value: 0 },
        { __type: 'def', value: { id: 0, target: [] } },
      ]),
    ).toThrow(TypeError);
    // Malformed def payloads
    expect(() => deserialize({ __type: 'def', value: 'bad' })).toThrow(TypeError);
    expect(() => deserialize({ __type: 'def', value: { id: -1, target: [] } })).toThrow(TypeError);
    expect(() => deserialize({ __type: 'def', value: { id: 0, target: 123 } })).toThrow(TypeError);
    expect(() =>
      deserialize({ __type: 'def', value: { id: 0, target: { __type: 'ref', value: 0 } } }),
    ).toThrow(TypeError);
    // Duplicate ID definition
    expect(() =>
      deserialize({
        __type: 'def',
        value: { id: 0, target: [{ __type: 'def', value: { id: 0, target: [] } }] },
      }),
    ).toThrow(TypeError);
    // Malformed container inside def
    expect(() =>
      deserialize({ __type: 'def', value: { id: 0, target: { __type: 'set', value: {} } } }),
    ).toThrow(TypeError);
    expect(() =>
      deserialize({
        __type: 'def',
        value: { id: 0, target: { __type: 'map', value: [['missing-value']] } },
      }),
    ).toThrow(TypeError);
    expect(() =>
      deserialize({ __type: 'def', value: { id: 0, target: { __type: 'object', value: [] } } }),
    ).toThrow(TypeError);
  });
});
