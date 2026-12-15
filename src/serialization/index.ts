import { SERIALIZATION_TAGS } from '../types/index.js';
import type { TaggedValue } from '../types/index.js';

/**
 * The current backup format version.
 * Increment this when the serialization format changes in a backwards-incompatible way.
 *
 * Reference definitions (`"def"`) and back-references (`"ref"`) are additive `__type`
 * tags within v1 so existing v1 backups remain readable without migration.
 */
export const BACKUP_VERSION = 1;

/**
 * Convert a Uint8Array to a base64-encoded string.
 *
 * Uses the browser-native `btoa` function with a binary string intermediate.
 * This approach avoids external dependencies and works in all modern browsers.
 */
function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * Convert a base64-encoded string back to a Uint8Array.
 */
function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Copy a view's bytes into a fresh, exactly-sized ArrayBuffer.
 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

/**
 * Check whether a value is a plain object (not an array, Date, Uint8Array, etc.).
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  // Accept both standard and null-prototype objects. `serialize` builds
  // records with `Object.create(null)` as a prototype-pollution defense, so
  // `deserialize` must also recurse into them — otherwise nested tagged values
  // are left encoded on a direct `serialize` -> `deserialize` round-trip.
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Tags whose `value` is a JSON array or object rather than a string.
 */
const STRUCTURED_TAGS: ReadonlySet<string> = new Set([
  SERIALIZATION_TAGS.SET,
  SERIALIZATION_TAGS.MAP,
  SERIALIZATION_TAGS.REG_EXP,
  SERIALIZATION_TAGS.TYPED_ARRAY,
  SERIALIZATION_TAGS.OBJECT,
  SERIALIZATION_TAGS.DEF,
  SERIALIZATION_TAGS.REF,
]);

type ArrayBufferViewConstructor = new (buffer: ArrayBuffer) => ArrayBufferView;

/**
 * Allowlist of view constructors that may be rebuilt from a backup. The `type`
 * name in a backup file is untrusted input, so it is never used to look up
 * arbitrary globals.
 */
const TYPED_ARRAY_CONSTRUCTORS: Readonly<Record<string, ArrayBufferViewConstructor>> =
  Object.assign(Object.create(null) as Record<string, ArrayBufferViewConstructor>, {
    Int8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    DataView,
  });

/**
 * Check whether a value matches the TaggedValue shape.
 *
 * String payloads are always treated as tags (the original format, and the
 * forward-compatibility path for unknown tags). Non-string payloads are only
 * treated as tags for the structured tags this version knows about, so user
 * records shaped like `{ __type, value: {...} }` are still recursed into and
 * their nested tagged values decoded.
 */
function isTaggedValue(value: unknown): value is TaggedValue {
  return (
    isPlainObject(value) &&
    typeof value['__type'] === 'string' &&
    'value' in value &&
    (typeof value['value'] === 'string' || STRUCTURED_TAGS.has(value['__type']))
  );
}

function invalidPayload(tag: string, value: unknown): TypeError {
  return new TypeError(`Invalid "${tag}" value in backup: ${JSON.stringify(value)}`);
}

function expectString(tag: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw invalidPayload(tag, value);
  }
  return value;
}

function expectStringFields<K extends string>(
  tag: string,
  value: unknown,
  keys: readonly K[],
): Record<K, string> {
  if (!isPlainObject(value) || !keys.every((key) => typeof value[key] === 'string')) {
    throw invalidPayload(tag, value);
  }
  return value as Record<K, string>;
}

function expectReferenceId(tag: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidPayload(tag, value);
  }
  return value;
}

function isTrackableContainer(value: unknown): value is object {
  return (
    Array.isArray(value) || value instanceof Set || value instanceof Map || isPlainObject(value)
  );
}

/**
 * Collect all trackable containers (`Array`, plain object, `Set`, `Map`) that
 * appear more than once or participate in a cycle within `root`.
 *
 * Uses an explicit stack so cyclic graphs terminate without overflowing the
 * call stack; containers visited only once require no identity wrapper.
 */
function findReferencedContainers(root: unknown): Set<object> {
  const visited = new Set<object>();
  const referenced = new Set<object>();
  const stack: unknown[] = [root];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!isTrackableContainer(current)) {
      continue;
    }
    if (visited.has(current)) {
      referenced.add(current);
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push(current[i]);
      }
    } else if (current instanceof Set) {
      for (const item of current) {
        stack.push(item);
      }
    } else if (current instanceof Map) {
      for (const [key, entryValue] of current) {
        stack.push(key);
        stack.push(entryValue);
      }
    } else if (isPlainObject(current)) {
      for (const key of Object.keys(current)) {
        stack.push(current[key]);
      }
    }
  }

  return referenced;
}

interface SerializeContext {
  referenced: ReadonlySet<object>;
  encodedIds: Map<object, number>;
  nextId: number;
}

/**
 * Recursively serialize a value, converting non-JSON-safe types to tagged representations.
 *
 * Currently handles:
 * - `Uint8Array` → `{ __type: "u8", value: "<base64>" }`
 * - `bigint` → `{ __type: "bigint", value: "<digits>" }`
 * - `Date` → `{ __type: "date", value: "<ISO 8601>" }`
 * - `ArrayBuffer` → `{ __type: "buffer", value: "<base64>" }`
 * - other typed arrays and `DataView` → `{ __type: "typed_array", value: { type, data: "<base64>" } }`
 * - `Set` → `{ __type: "set", value: [...values] }`
 * - `Map` → `{ __type: "map", value: [[key, value], ...] }`
 * - `RegExp` → `{ __type: "regex", value: { source, flags } }`
 * - plain object with its own `__type` key → `{ __type: "object", value: { ...fields } }`
 * - `NaN`, `Infinity`, `-Infinity` and `-0` → `{ __type: "number", value: "NaN" }` etc.
 * - cyclic or shared `Array`, plain object, `Set`, and `Map` → `{ __type: "def", value: { id, target } }`
 *   and `{ __type: "ref", value: id }`
 *
 * JSON-safe primitives (string, finite number, boolean, null) pass through unchanged.
 * Plain objects and arrays are recursively processed; unique (non-cyclic,
 * non-shared) containers emit no reference wrapper so existing backups stay compact.
 *
 * @param value - The value to serialize.
 * @returns The serialized value, safe for `JSON.stringify`.
 */
export function serialize(value: unknown): unknown {
  const ctx: SerializeContext = {
    referenced: findReferencedContainers(value),
    encodedIds: new Map(),
    nextId: 0,
  };
  return serializeWithContext(value, ctx);
}

function serializeContainer(value: object, ctx: SerializeContext): unknown {
  if (value instanceof Set) {
    return {
      __type: SERIALIZATION_TAGS.SET,
      value: Array.from(value, (item) => serializeWithContext(item, ctx)),
    } satisfies TaggedValue;
  }

  if (value instanceof Map) {
    return {
      __type: SERIALIZATION_TAGS.MAP,
      value: Array.from(value, ([key, entryValue]) => [
        serializeWithContext(key, ctx),
        serializeWithContext(entryValue, ctx),
      ]),
    } satisfies TaggedValue;
  }

  if (Array.isArray(value)) {
    return value.map((item) => serializeWithContext(item, ctx));
  }

  const record = value as Record<string, unknown>;
  const fields = mapFields(record, (field) => serializeWithContext(field, ctx));
  // A user record with its own `__type` key could be mistaken for a tag on
  // import, so wrap it in an escape envelope that is decoded field by field.
  if (Object.prototype.hasOwnProperty.call(record, '__type')) {
    return { __type: SERIALIZATION_TAGS.OBJECT, value: fields } satisfies TaggedValue;
  }
  return fields;
}

function serializeWithContext(value: unknown, ctx: SerializeContext): unknown {
  // Uint8Array → tagged base64
  if (value instanceof Uint8Array) {
    return {
      __type: SERIALIZATION_TAGS.UINT8,
      value: uint8ArrayToBase64(value),
    } satisfies TaggedValue;
  }

  if (ArrayBuffer.isView(value)) {
    // The built-in toStringTag gives the base type name even for subclasses
    // and minified code, unlike `constructor.name`.
    const type = Object.prototype.toString.call(value).slice(8, -1);
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return {
      __type: SERIALIZATION_TAGS.TYPED_ARRAY,
      value: { type, data: uint8ArrayToBase64(bytes) },
    } satisfies TaggedValue;
  }

  if (value instanceof ArrayBuffer) {
    return {
      __type: SERIALIZATION_TAGS.ARRAY_BUFFER,
      value: uint8ArrayToBase64(new Uint8Array(value)),
    } satisfies TaggedValue;
  }

  if (typeof value === 'bigint') {
    return { __type: SERIALIZATION_TAGS.BIGINT, value: value.toString() } satisfies TaggedValue;
  }

  // JSON.stringify writes NaN and ±Infinity as null and -0 as 0.
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
    return {
      __type: SERIALIZATION_TAGS.NUMBER,
      value: Object.is(value, -0) ? '-0' : String(value),
    } satisfies TaggedValue;
  }

  if (value instanceof Date) {
    return { __type: SERIALIZATION_TAGS.DATE, value: value.toISOString() } satisfies TaggedValue;
  }

  if (value instanceof RegExp) {
    return {
      __type: SERIALIZATION_TAGS.REG_EXP,
      value: { source: value.source, flags: value.flags },
    } satisfies TaggedValue;
  }

  if (isTrackableContainer(value)) {
    if (ctx.referenced.has(value)) {
      const existingId = ctx.encodedIds.get(value);
      if (existingId !== undefined) {
        return { __type: SERIALIZATION_TAGS.REF, value: existingId } satisfies TaggedValue;
      }
      // Register the ID before encoding children so cyclic back-edges emit `ref`.
      const id = ctx.nextId++;
      ctx.encodedIds.set(value, id);
      const target = serializeContainer(value, ctx);
      return {
        __type: SERIALIZATION_TAGS.DEF,
        value: { id, target },
      } satisfies TaggedValue;
    }
    return serializeContainer(value, ctx);
  }

  // JSON-safe primitives pass through unchanged
  return value;
}

/**
 * Apply `fn` to each own enumerable field, building a null-prototype object
 * (a prototype-pollution defense for keys like `__proto__`).
 */
function mapFields(
  value: Record<string, unknown>,
  fn: (field: unknown) => unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    result[key] = fn(value[key]);
  }
  return result;
}

/**
 * Recursively deserialize a value, converting tagged representations back to native types.
 *
 * Reverses every tag produced by {@link serialize}, restoring cyclic and shared
 * container identities for `"def"` / `"ref"` tags. A malformed payload for a
 * known tag throws a `TypeError` (or a `RangeError` for an invalid date);
 * unknown tags are returned unchanged with a warning.
 *
 * @param value - The value to deserialize.
 * @returns The deserialized value with native types restored.
 */
export function deserialize(value: unknown): unknown {
  return deserializeWithContext(value, new Map());
}

function decodeSetItems(items: unknown, registry: Map<number, unknown>, id?: number): Set<unknown> {
  if (!Array.isArray(items)) {
    throw invalidPayload(SERIALIZATION_TAGS.SET, items);
  }
  const set = new Set<unknown>();
  if (id !== undefined) {
    registry.set(id, set);
  }
  for (const item of items) {
    set.add(deserializeWithContext(item, registry));
  }
  return set;
}

function decodeMapEntries(
  entries: unknown,
  registry: Map<number, unknown>,
  id?: number,
): Map<unknown, unknown> {
  if (
    !Array.isArray(entries) ||
    !entries.every((entry) => Array.isArray(entry) && entry.length === 2)
  ) {
    throw invalidPayload(SERIALIZATION_TAGS.MAP, entries);
  }
  const map = new Map<unknown, unknown>();
  if (id !== undefined) {
    registry.set(id, map);
  }
  for (const [rawKey, rawVal] of entries as [unknown, unknown][]) {
    map.set(deserializeWithContext(rawKey, registry), deserializeWithContext(rawVal, registry));
  }
  return map;
}

function populatePlainObject(
  id: number,
  source: Record<string, unknown>,
  registry: Map<number, unknown>,
): Record<string, unknown> {
  const obj: Record<string, unknown> = Object.create(null);
  registry.set(id, obj);
  for (const key of Object.keys(source)) {
    obj[key] = deserializeWithContext(source[key], registry);
  }
  return obj;
}

function decodeDefinedContainer(
  id: number,
  target: unknown,
  registry: Map<number, unknown>,
): unknown {
  if (Array.isArray(target)) {
    const arr: unknown[] = [];
    registry.set(id, arr);
    for (const item of target) {
      arr.push(deserializeWithContext(item, registry));
    }
    return arr;
  }

  if (isTaggedValue(target)) {
    switch (target.__type) {
      case SERIALIZATION_TAGS.SET:
        return decodeSetItems(target.value, registry, id);

      case SERIALIZATION_TAGS.MAP:
        return decodeMapEntries(target.value, registry, id);

      case SERIALIZATION_TAGS.OBJECT:
        if (!isPlainObject(target.value)) {
          throw invalidPayload(SERIALIZATION_TAGS.OBJECT, target.value);
        }
        return populatePlainObject(id, target.value, registry);

      default:
        throw invalidPayload(SERIALIZATION_TAGS.DEF, target);
    }
  }

  if (isPlainObject(target)) {
    return populatePlainObject(id, target, registry);
  }

  throw invalidPayload(SERIALIZATION_TAGS.DEF, target);
}

function deserializeWithContext(value: unknown, registry: Map<number, unknown>): unknown {
  // Check for tagged values first
  if (isTaggedValue(value)) {
    const tag = value.__type;
    switch (tag) {
      case SERIALIZATION_TAGS.UINT8:
        return base64ToUint8Array(expectString(tag, value.value));

      case SERIALIZATION_TAGS.BIGINT:
        return BigInt(expectString(tag, value.value));

      case SERIALIZATION_TAGS.NUMBER:
        switch (value.value) {
          case 'NaN':
            return NaN;
          case 'Infinity':
            return Infinity;
          case '-Infinity':
            return -Infinity;
          case '-0':
            return -0;
          default:
            throw invalidPayload(tag, value.value);
        }

      case SERIALIZATION_TAGS.DATE: {
        const date = new Date(expectString(tag, value.value));
        if (Number.isNaN(date.getTime())) {
          throw new RangeError(`Invalid date value in backup: "${value.value}"`);
        }
        return date;
      }

      case SERIALIZATION_TAGS.ARRAY_BUFFER:
        return toArrayBuffer(base64ToUint8Array(expectString(tag, value.value)));

      case SERIALIZATION_TAGS.TYPED_ARRAY: {
        const { type, data } = expectStringFields(tag, value.value, ['type', 'data'] as const);
        const buffer = toArrayBuffer(base64ToUint8Array(data));
        const Ctor = TYPED_ARRAY_CONSTRUCTORS[type];
        if (!Ctor) {
          console.warn(
            `[idb-backup] Unknown typed array type "${type}" — returning an ArrayBuffer.`,
          );
          return buffer;
        }
        return new Ctor(buffer);
      }

      case SERIALIZATION_TAGS.SET:
        return decodeSetItems(value.value, registry);

      case SERIALIZATION_TAGS.MAP:
        return decodeMapEntries(value.value, registry);

      case SERIALIZATION_TAGS.REG_EXP: {
        const { source, flags } = expectStringFields(tag, value.value, [
          'source',
          'flags',
        ] as const);
        return new RegExp(source, flags);
      }

      case SERIALIZATION_TAGS.OBJECT:
        // Escaped user record: decode its fields, but never the record itself.
        if (!isPlainObject(value.value)) {
          throw invalidPayload(tag, value.value);
        }
        return mapFields(value.value, (field) => deserializeWithContext(field, registry));

      case SERIALIZATION_TAGS.DEF: {
        if (!isPlainObject(value.value) || !('id' in value.value) || !('target' in value.value)) {
          throw invalidPayload(tag, value.value);
        }
        const id = expectReferenceId(tag, value.value['id']);
        if (registry.has(id)) {
          throw new TypeError(`Duplicate reference id ${id} in backup`);
        }
        return decodeDefinedContainer(id, value.value['target'], registry);
      }

      case SERIALIZATION_TAGS.REF: {
        const id = expectReferenceId(tag, value.value);
        if (!registry.has(id)) {
          throw new TypeError(`Unresolved reference id ${id} in backup`);
        }
        return registry.get(id);
      }

      default:
        // Unknown tag — likely written by a newer serializer. Warn so the caller
        // knows the value wasn't decoded, then return as-is (forward compatibility).
        console.warn(
          `[idb-backup] Unknown __type tag "${value.__type}" — returning the tagged value unchanged.`,
        );
        return value;
    }
  }

  // Recursively process arrays
  if (Array.isArray(value)) {
    return value.map((item) => deserializeWithContext(item, registry));
  }

  // Recursively process plain objects
  if (isPlainObject(value)) {
    return mapFields(value, (field) => deserializeWithContext(field, registry));
  }

  // JSON-safe primitives pass through unchanged
  return value;
}
