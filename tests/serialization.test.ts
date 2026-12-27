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

describe('undefined serialization', () => {
  it('encodes undefined as a tagged value', () => {
    expect(serialize(undefined)).toEqual({ __type: 'undefined', value: '' });
    expect(deserialize({ __type: 'undefined', value: '' })).toBeUndefined();
  });

  it('survives a JSON round-trip inside a record', () => {
    const sparse: unknown[] = [1];
    sparse[2] = 3;
    const record = {
      note: undefined,
      list: [1, undefined, 3],
      sparse,
      tags: new Set([undefined]),
      lookup: new Map([['missing', undefined]]),
    };
    const restored = deserialize(JSON.parse(JSON.stringify(serialize(record)))) as typeof record;
    expect(Object.keys(restored)).toContain('note');
    expect(restored.note).toBeUndefined();
    expect(restored.list).toStrictEqual([1, undefined, 3]);
    expect(restored.sparse).toStrictEqual(sparse);
    expect(Object.hasOwn(restored.sparse, 1)).toBe(false);
    expect(Object.hasOwn(restored.list, 1)).toBe(true);
    expect([...restored.tags]).toStrictEqual([undefined]);
    expect(restored.lookup.has('missing')).toBe(true);
    expect(restored.lookup.get('missing')).toBeUndefined();
  });

  it('keeps leading and trailing holes and a literal marker-shaped object', () => {
    const marker = { __type: 'array_hole', value: '' };
    const slots = new Array<unknown>(5);
    slots[1] = undefined;
    slots[2] = marker;
    slots[3] = new Array<unknown>(2);
    const restored = deserialize(JSON.parse(JSON.stringify(serialize(slots)))) as unknown[];

    expect(restored[2]).toEqual(marker);
    expect(restored).toHaveLength(5);
    expect(Object.keys(restored)).toEqual(['1', '2', '3']);
    expect(Object.keys(restored[3] as unknown[])).toEqual([]);
    expect(restored[3]).toHaveLength(2);
    const direct = deserialize(serialize(slots)) as unknown[];
    expect(direct).toStrictEqual(restored);
  });

  it('reuses one frozen hole marker and keeps the per-index backup format', () => {
    const sparse = new Array<unknown>(4);
    sparse[2] = 'x';
    const encoded = serialize(sparse) as unknown[];

    expect(encoded[0]).toBe(encoded[1]);
    expect(encoded[0]).toBe(encoded[3]);
    expect(Object.isFrozen(encoded[0])).toBe(true);
    expect(JSON.parse(JSON.stringify(encoded))).toStrictEqual([
      { __type: 'array_hole', value: '' },
      { __type: 'array_hole', value: '' },
      'x',
      { __type: 'array_hole', value: '' },
    ]);
  });

  it('rejects a malformed hole marker inside an array rather than dropping the index', () => {
    expect(() => deserialize([{ __type: 'array_hole', value: 'invalid' }])).toThrow(TypeError);
  });

  it('rejects hole markers outside array slots and preserves escaped records', () => {
    for (const marker of [
      { __type: 'array_hole', value: '' },
      { __type: 'array_hole', value: null },
      { __type: 'array_hole' },
    ]) {
      expect(() => deserialize(marker)).toThrow(TypeError);
      expect(() => deserialize({ field: marker })).toThrow(TypeError);
      const escaped = JSON.parse(JSON.stringify(serialize({ field: marker })));
      expect(deserialize(escaped)).toEqual({ field: marker });
    }
  });

  it.each([
    { value: 'x' },
    { value: null },
    { value: 0 },
    { value: false },
    { value: [] },
    { value: {} },
  ])('rejects malformed undefined payload $value', ({ value }) => {
    expect(() => deserialize({ __type: 'undefined', value })).toThrow(TypeError);
  });

  it('rejects an undefined marker with no payload', () => {
    expect(() => deserialize({ __type: 'undefined' })).toThrow(TypeError);
    expect(() => deserialize({ field: { __type: 'undefined' } })).toThrow(TypeError);
    expect(() => deserialize([{ __type: 'undefined' }])).toThrow(TypeError);
  });

  it('preserves an application record shaped like an undefined marker without a payload', () => {
    const record = { __type: 'undefined' };
    const restored = deserialize(JSON.parse(JSON.stringify(serialize(record))));
    expect(restored).toEqual(record);
  });

  it('preserves an application record shaped like a malformed undefined tag when escaped', () => {
    const record = { __type: 'undefined', value: { previous: undefined } };
    const restored = deserialize(JSON.parse(JSON.stringify(serialize(record)))) as typeof record;
    expect(restored).toEqual(record);
    expect(Object.keys(restored.value)).toEqual(['previous']);
  });
});
