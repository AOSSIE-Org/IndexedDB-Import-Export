import { describe, it, expect } from 'vitest';
import { exportDB } from '../src/core/exporter.js';
import { importDB } from '../src/core/importer.js';
import {
  setupFakeIDB,
  uniqueDBName,
  createTestDB,
  readAllFromStore,
} from './helpers/idb-helpers.js';

setupFakeIDB();

describe('exportDB → importDB round-trip', () => {
  it('export → overwrite import → re-export produces identical data', async () => {
    const sourceDB = uniqueDBName('rt-source');
    const targetDB = uniqueDBName('rt-target');

    const db = await createTestDB(sourceDB, 1, [
      {
        name: 'users',
        keyPath: 'id',
        records: [
          { value: { id: 1, name: 'Alice', active: true } },
          { value: { id: 2, name: 'Bob', active: false } },
        ],
      },
    ]);
    db.close();

    // Export from source
    const backup = await exportDB({ dbName: sourceDB });

    // Import into target
    await importDB({
      dbName: targetDB,
      backupData: backup,
      strategy: 'overwrite',
    });

    // Re-export from target
    const reExport = await exportDB({ dbName: targetDB });

    // Compare data (ignore dynamic fields)
    expect(reExport.backupVersion).toBe(backup.backupVersion);
    expect(reExport.databaseVersion).toBe(backup.databaseVersion);
    expect(reExport.schema).toEqual(backup.schema);
    expect(reExport.stores).toEqual(backup.stores);
  });

  it('round-trip preserves bigint, Date, and Uint8Array values', async () => {
    const sourceDB = uniqueDBName('rt-types-src');
    const targetDB = uniqueDBName('rt-types-tgt');

    const originalDate = new Date('2026-06-15T10:30:00Z');
    const originalBigint = 123456789012345678901234567890n;
    const originalBytes = new Uint8Array([0xff, 0x00, 0xab, 0xcd]);

    const db = await createTestDB(sourceDB, 1, [
      {
        name: 'typed',
        keyPath: 'id',
        records: [
          {
            value: {
              id: 'rec1',
              amount: originalBigint,
              createdAt: originalDate,
              payload: originalBytes,
            },
          },
        ],
      },
    ]);
    db.close();

    const backup = await exportDB({ dbName: sourceDB });
    await importDB({
      dbName: targetDB,
      backupData: backup,
      strategy: 'overwrite',
    });

    const records = await readAllFromStore(targetDB, 'typed');
    expect(records).toHaveLength(1);

    const value = records[0]!.value as Record<string, unknown>;
    expect(value['amount']).toBe(originalBigint);
    expect(value['createdAt']).toBeInstanceOf(Date);
    expect((value['createdAt'] as Date).getTime()).toBe(originalDate.getTime());
    expect(value['payload']).toBeInstanceOf(Uint8Array);
    expect(value['payload']).toEqual(originalBytes);
  });

  it('round-trip preserves Set, Map, RegExp, ArrayBuffer, and typed array values', async () => {
    const sourceDB = uniqueDBName('rt-clone-src');
    const targetDB = uniqueDBName('rt-clone-tgt');

    const original = {
      id: 'rec1',
      tags: new Set(['a', 'b']),
      scores: new Map<string, bigint>([['alice', 10n]]),
      pattern: /^id-\d+$/i,
      raw: new Uint8Array([1, 2, 3]).buffer,
      samples: new Float32Array([0.5, 1.5]),
    };

    const db = await createTestDB(sourceDB, 1, [
      { name: 'clones', keyPath: 'id', records: [{ value: original }] },
    ]);
    db.close();

    // Go through JSON text, as a real backup file would.
    const backup = JSON.parse(JSON.stringify(await exportDB({ dbName: sourceDB })));
    await importDB({ dbName: targetDB, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(targetDB, 'clones');
    const value = records[0]!.value as typeof original;
    expect(value.tags).toEqual(original.tags);
    expect(value.scores).toEqual(original.scores);
    expect(value.pattern).toEqual(original.pattern);
    expect(value.raw).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(value.raw)).toEqual(new Uint8Array([1, 2, 3]));
    expect(value.samples).toEqual(original.samples);
  });

  it('round-trip preserves NaN, Infinity and -0 in values and keys', async () => {
    const sourceDB = uniqueDBName('rt-numbers-src');
    const targetDB = uniqueDBName('rt-numbers-tgt');

    const db = await createTestDB(sourceDB, 1, [
      {
        name: 'limits',
        records: [
          { key: -Infinity, value: { ratio: NaN, offset: -0 } },
          { key: Infinity, value: { ratio: 1, offset: 0 } },
        ],
      },
    ]);
    db.close();

    // Go through JSON text, as a real backup file would.
    const backup = JSON.parse(JSON.stringify(await exportDB({ dbName: sourceDB })));
    await importDB({ dbName: targetDB, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(targetDB, 'limits');
    expect(records.map((record) => record.key)).toEqual([-Infinity, Infinity]);
    const value = records[0]!.value as { ratio: number; offset: number };
    expect(value.ratio).toBeNaN();
    expect(Object.is(value.offset, -0)).toBe(true);
  });

  it('round-trip preserves undefined fields, array entries, and NaN', async () => {
    const sourceDB = uniqueDBName('rt-undefined-src');
    const targetDB = uniqueDBName('rt-undefined-tgt');

    const slots = new Array<string | undefined>(4);
    slots[0] = 'a';
    slots[1] = undefined;
    slots[3] = 'c';
    const original = { id: 1, deletedAt: undefined, slots, ratio: NaN };

    const db = await createTestDB(sourceDB, 1, [
      { name: 'items', keyPath: 'id', records: [{ value: original }] },
    ]);
    db.close();

    // Go through JSON text, as a real backup file would.
    const backup = JSON.parse(JSON.stringify(await exportDB({ dbName: sourceDB })));
    await importDB({ dbName: targetDB, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(targetDB, 'items');
    const value = records[0]!.value as typeof original;
    expect(Object.hasOwn(value, 'deletedAt')).toBe(true);
    expect(Object.hasOwn(value.slots, 1)).toBe(true);
    expect(Object.hasOwn(value.slots, 2)).toBe(false);
    expect(value).toStrictEqual(original);
    expect(value.ratio).toBeNaN();
  });

  it('rejects a malformed record before writing any merge updates', async () => {
    const dbName = uniqueDBName('rt-invalid-tag-merge');
    const original = { id: 1, name: 'before' };
    const db = await createTestDB(dbName, 1, [
      { name: 'items', keyPath: 'id', records: [{ value: original }] },
    ]);
    db.close();

    const backup = await exportDB({ dbName });
    backup.stores.items = [
      { key: 1, value: { id: 1, name: 'after' } },
      { key: 2, value: { id: 2, name: { __type: 'undefined', value: null } } },
    ];
    await expect(importDB({ dbName, backupData: backup, strategy: 'merge' })).rejects.toThrow(
      TypeError,
    );
    const restored = await readAllFromStore(dbName, 'items');
    expect(restored.map(({ value }) => value)).toStrictEqual([original]);
  });

  it('ignores a malformed records-only entry the import would not write', async () => {
    for (const strategy of ['overwrite', 'merge'] as const) {
      const dbName = uniqueDBName(`rt-unused-entry-${strategy}`);
      const original = { id: 1, name: 'before' };
      const db = await createTestDB(dbName, 1, [
        { name: 'items', keyPath: 'id', records: [{ value: original }] },
      ]);
      db.close();

      const backup = await exportDB({ dbName });
      backup.stores.items = [{ key: 1, value: { id: 1, name: 'after' } }];
      backup.stores.orphan = [{ key: 1, value: { __type: 'undefined', value: null } }];
      await importDB({ dbName, backupData: backup, strategy });

      const restored = await readAllFromStore(dbName, 'items');
      expect(restored.map(({ value }) => value)).toStrictEqual([{ id: 1, name: 'after' }]);
    }
  });

  it('rolls back a queued merge update when a later put throws', async () => {
    const dbName = uniqueDBName('rt-invalid-key-merge');
    const original = { id: 1, name: 'before' };
    const db = await createTestDB(dbName, 1, [
      { name: 'items', keyPath: 'id', records: [{ value: original }] },
    ]);
    db.close();

    const backupData = await exportDB({ dbName });
    backupData.stores.items = [
      { key: 1, value: { id: 1, name: 'after' } },
      // Both values decode, but the second put needs an inline id and throws synchronously.
      { key: 2, value: { name: 'missing id' } },
    ];

    await expect(importDB({ dbName, backupData, strategy: 'merge' })).rejects.toMatchObject({
      name: 'DataError',
    });
    const restored = await readAllFromStore(dbName, 'items');
    expect(restored.map(({ value }) => value)).toStrictEqual([original]);
  });

  it.each([{ __type: 'undefined' }, { __type: 'array_hole', value: null }])(
    'preserves existing data when overwrite encounters an invalid $__type marker',
    async (marker) => {
      const dbName = uniqueDBName('rt-invalid-tag-overwrite');
      const original = { id: 1, name: 'before' };
      const db = await createTestDB(dbName, 1, [
        { name: 'items', keyPath: 'id', records: [{ value: original }] },
      ]);
      db.close();

      const backup = await exportDB({ dbName });
      backup.stores.items = [
        { key: 1, value: { id: 1, name: 'after' } },
        { key: 2, value: { id: 2, name: marker } },
      ];
      let confirmed = false;
      await expect(
        importDB({
          dbName,
          backupData: backup,
          strategy: 'overwrite',
          onBeforeImport: () => {
            confirmed = true;
            return true;
          },
        }),
      ).rejects.toThrow(TypeError);

      // The import was confirmed, but decoding failed before any writes.
      expect(confirmed).toBe(true);
      const restored = await readAllFromStore(dbName, 'items');
      expect(restored.map(({ value }) => value)).toStrictEqual([original]);
    },
  );

  it('round-trip preserves multiple stores with indexes', async () => {
    const sourceDB = uniqueDBName('rt-schema-src');
    const targetDB = uniqueDBName('rt-schema-tgt');

    const db = await createTestDB(sourceDB, 2, [
      {
        name: 'products',
        keyPath: 'sku',
        indexes: [
          { name: 'by_category', keyPath: 'category', unique: false },
          {
            name: 'by_tags',
            keyPath: 'tags',
            unique: false,
            multiEntry: true,
          },
        ],
        records: [
          {
            value: {
              sku: 'ABC-001',
              category: 'electronics',
              tags: ['sale', 'new'],
            },
          },
        ],
      },
      {
        name: 'orders',
        keyPath: 'orderId',
        autoIncrement: true,
        indexes: [{ name: 'by_customer', keyPath: 'customerId', unique: false }],
        records: [{ value: { customerId: 'cust-1', total: 99.99 } }],
      },
    ]);
    db.close();

    const backup = await exportDB({ dbName: sourceDB });
    await importDB({
      dbName: targetDB,
      backupData: backup,
      strategy: 'overwrite',
    });

    // Verify schema via re-export
    const reExport = await exportDB({ dbName: targetDB });

    expect(reExport.schema['products']!.keyPath).toBe('sku');
    expect(reExport.schema['products']!.indexes).toHaveLength(2);
    expect(reExport.schema['products']!.indexes.find((i) => i.name === 'by_tags')!.multiEntry).toBe(
      true,
    );

    expect(reExport.schema['orders']!.autoIncrement).toBe(true);
    expect(reExport.schema['orders']!.indexes).toHaveLength(1);

    // Verify data
    expect(reExport.stores['products']).toHaveLength(1);
    expect(reExport.stores['orders']).toHaveLength(1);
  });

  it('export → merge import into empty DB matches overwrite', async () => {
    const sourceDB = uniqueDBName('rt-merge-src');
    const overwriteDB = uniqueDBName('rt-merge-ow');
    const mergeDB = uniqueDBName('rt-merge-mg');

    const db = await createTestDB(sourceDB, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Item1' } }, { value: { id: 2, name: 'Item2' } }],
      },
    ]);
    db.close();

    const backup = await exportDB({ dbName: sourceDB });

    // Import via overwrite into one DB
    await importDB({
      dbName: overwriteDB,
      backupData: backup,
      strategy: 'overwrite',
    });

    // Import via merge into a fresh (empty) DB
    await importDB({
      dbName: mergeDB,
      backupData: backup,
      strategy: 'merge',
    });

    const overwriteRecords = await readAllFromStore(overwriteDB, 'items');
    const mergeRecords = await readAllFromStore(mergeDB, 'items');

    // Same data in both (key + value), order-independent
    const normalize = (records: Array<{ key: unknown; value: unknown }>) =>
      [...records]
        .map((r) => ({ key: r.key, value: r.value }))
        .sort((a, b) => JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)));

    expect(normalize(mergeRecords)).toEqual(normalize(overwriteRecords));
  });
});
