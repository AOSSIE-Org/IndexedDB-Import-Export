import { describe, it, expect, vi } from 'vitest';
import { importDB } from '../src/core/importer.js';
import { exportDB } from '../src/core/exporter.js';
import type { ExportFormat, ImportSummary } from '../src/types/index.js';
import {
  setupFakeIDB,
  uniqueDBName,
  createTestDB,
  readAllFromStore,
} from './helpers/idb-helpers.js';

setupFakeIDB();

/**
 * Build a minimal valid {@link ExportFormat} for testing.
 *
 * Callers can override any field via the `overrides` parameter.
 */
function buildBackup(
  overrides: Partial<ExportFormat> & {
    schema?: ExportFormat['schema'];
    stores?: ExportFormat['stores'];
  } = {},
): ExportFormat {
  return {
    backupVersion: 1,
    databaseName: 'test',
    databaseVersion: 1,
    exportedAt: new Date().toISOString(),
    schema: {},
    stores: {},
    ...overrides,
  };
}

describe('importDB', () => {
  // ─── Happy-path tests ──────────────────────────────────────────────

  it('imports into a fresh (non-existent) database', async () => {
    const dbName = uniqueDBName('fresh');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        users: {
          keyPath: 'id',
          autoIncrement: false,
          indexes: [],
        },
      },
      stores: {
        users: [
          { key: 1, value: { id: 1, name: 'Alice' } },
          { key: 2, value: { id: 2, name: 'Bob' } },
        ],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'users');
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.value)).toContainEqual({
      id: 1,
      name: 'Alice',
    });
    expect(records.map((r) => r.value)).toContainEqual({
      id: 2,
      name: 'Bob',
    });
  });

  it('"overwrite" strategy clears existing data before import', async () => {
    const dbName = uniqueDBName('overwrite');

    // Pre-populate the database with different records
    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [
          { value: { id: 1, name: 'OldItem1' } },
          { value: { id: 2, name: 'OldItem2' } },
          { value: { id: 3, name: 'OldItem3' } },
        ],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 2,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 'new-1', value: { id: 'new-1', name: 'NewItem' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ id: 'new-1', name: 'NewItem' });
  });

  it('"merge" strategy preserves existing records and adds new ones', async () => {
    const dbName = uniqueDBName('merge-add');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Existing' } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 2, value: { id: 2, name: 'New' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'merge' });

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.value)).toContainEqual({
      id: 1,
      name: 'Existing',
    });
    expect(records.map((r) => r.value)).toContainEqual({
      id: 2,
      name: 'New',
    });
  });

  it('imported records are deserialized correctly (bigint, Date, Uint8Array)', async () => {
    const dbName = uniqueDBName('deserialize');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        data: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        data: [
          {
            key: 'rec1',
            value: {
              id: 'rec1',
              amount: { __type: 'bigint', value: '42' },
              createdAt: {
                __type: 'date',
                value: '2026-01-15T12:00:00.000Z',
              },
              payload: { __type: 'u8', value: 'AQID' }, // [1, 2, 3] in base64
            },
          },
        ],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'data');
    expect(records).toHaveLength(1);

    const value = records[0]!.value as Record<string, unknown>;
    expect(value['amount']).toBe(42n);
    expect(value['createdAt']).toBeInstanceOf(Date);
    expect((value['createdAt'] as Date).toISOString()).toBe('2026-01-15T12:00:00.000Z');
    expect(value['payload']).toBeInstanceOf(Uint8Array);
    expect(value['payload']).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('object stores and indexes are created matching the backup schema', async () => {
    const dbName = uniqueDBName('schema-match');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        products: {
          keyPath: 'sku',
          autoIncrement: false,
          indexes: [
            {
              name: 'by_category',
              keyPath: 'category',
              unique: false,
              multiEntry: false,
            },
            {
              name: 'by_tags',
              keyPath: 'tags',
              unique: false,
              multiEntry: true,
            },
          ],
        },
      },
      stores: {
        products: [],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    // Open the database and inspect the schema
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    expect(db.objectStoreNames.contains('products')).toBe(true);

    const tx = db.transaction('products', 'readonly');
    const store = tx.objectStore('products');

    expect(store.keyPath).toBe('sku');
    expect(store.autoIncrement).toBe(false);
    expect(store.indexNames.contains('by_category')).toBe(true);
    expect(store.indexNames.contains('by_tags')).toBe(true);

    const categoryIdx = store.index('by_category');
    expect(categoryIdx.unique).toBe(false);
    expect(categoryIdx.multiEntry).toBe(false);

    const tagsIdx = store.index('by_tags');
    expect(tagsIdx.multiEntry).toBe(true);

    tx.abort();
    db.close();
  });

  it('database version is set correctly from the backup', async () => {
    const dbName = uniqueDBName('version');

    const backup = buildBackup({
      databaseVersion: 7,
      schema: {
        store: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        store: [],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    expect(db.version).toBe(7);
    db.close();
  });

  // ─── Out-of-line key tests ─────────────────────────────────────────

  it('overwrite with out-of-line key store', async () => {
    const dbName = uniqueDBName('ool-overwrite');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        blobs: { keyPath: null, autoIncrement: false, indexes: [] },
      },
      stores: {
        blobs: [
          { key: 'k1', value: { data: 'hello' } },
          { key: 'k2', value: { data: 'world' } },
        ],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'blobs');
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.key)).toContain('k1');
    expect(records.map((r) => r.key)).toContain('k2');
  });

  // ─── Merge-specific tests ─────────────────────────────────────────

  it('merge upserts existing records (updates by key)', async () => {
    const dbName = uniqueDBName('merge-upsert');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Original', score: 10 } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 1, value: { id: 1, name: 'Updated', score: 99 } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'merge' });

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({
      id: 1,
      name: 'Updated',
      score: 99,
    });
  });

  it('merge with new stores triggers version bump', async () => {
    const dbName = uniqueDBName('merge-new-store');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'existing',
        keyPath: 'id',
        records: [{ value: { id: 1, data: 'keep' } }],
      },
    ]);
    const originalVersion = db.version;
    db.close();

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        existing: { keyPath: 'id', autoIncrement: false, indexes: [] },
        brandNew: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        existing: [],
        brandNew: [{ key: 1, value: { id: 1, label: 'new-store-record' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'merge' });

    const dbAfter = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    expect(dbAfter.version).toBe(originalVersion + 1);
    expect(dbAfter.objectStoreNames.contains('brandNew')).toBe(true);

    dbAfter.close();

    // Verify the new store has the imported record
    const newRecords = await readAllFromStore(dbName, 'brandNew');
    expect(newRecords).toHaveLength(1);
    expect(newRecords[0]!.value).toEqual({
      id: 1,
      label: 'new-store-record',
    });

    // Verify existing store data is preserved
    const existingRecords = await readAllFromStore(dbName, 'existing');
    expect(existingRecords).toHaveLength(1);
    expect(existingRecords[0]!.value).toEqual({ id: 1, data: 'keep' });
  });

  it('merge with no new stores keeps same version', async () => {
    const dbName = uniqueDBName('merge-same-ver');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'A' } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 2, value: { id: 2, name: 'B' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'merge' });

    const dbAfter = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    expect(dbAfter.version).toBe(1);
    dbAfter.close();
  });

  // ─── Edge cases ────────────────────────────────────────────────────

  it('merge creates a non-existent database from the backup', async () => {
    const dbName = uniqueDBName('merge-fresh');
    const backup = buildBackup({
      databaseVersion: 3,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 1, value: { id: 1, name: 'Imported' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'merge' });

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toEqual([{ key: 1, value: { id: 1, name: 'Imported' } }]);
  });

  it('rejects an invalid backup version before probing the database', async () => {
    const openSpy = vi.spyOn(indexedDB, 'open');
    const backup = buildBackup({ databaseVersion: 0 });

    try {
      await expect(
        importDB({
          dbName: uniqueDBName('invalid-version'),
          backupData: backup,
          strategy: 'merge',
        }),
      ).rejects.toThrow(
        'Invalid backup database version: expected a positive safe integer, received 0.',
      );
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('rejects synchronous errors while creating a database for merge', async () => {
    const dbName = uniqueDBName('merge-create-error');
    const backup = buildBackup({ databaseVersion: 1 });
    const originalOpen = indexedDB.open.bind(indexedDB);
    let callCount = 0;
    const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
      callCount += 1;
      if (callCount === 2) {
        throw new TypeError('invalid database version');
      }
      return version === undefined ? originalOpen(name) : originalOpen(name, version);
    });

    try {
      await expect(importDB({ dbName, backupData: backup, strategy: 'merge' })).rejects.toThrow(
        `Failed to create database "${dbName}": TypeError: invalid database version`,
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('importing backup with empty stores is a no-op', async () => {
    const dbName = uniqueDBName('empty-stores');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Unchanged' } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {},
    });

    await importDB({ dbName, backupData: backup, strategy: 'merge' });

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ id: 1, name: 'Unchanged' });
  });

  it('overwrite correctly recreates stores from schema', async () => {
    const dbName = uniqueDBName('overwrite-recreate');

    // Create a database with a specific schema
    const db = await createTestDB(dbName, 1, [
      {
        name: 'old_store',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'old' } }],
      },
    ]);
    db.close();

    // Overwrite with a completely different schema
    const backup = buildBackup({
      databaseVersion: 2,
      schema: {
        new_store: {
          keyPath: 'key',
          autoIncrement: true,
          indexes: [
            {
              name: 'by_label',
              keyPath: 'label',
              unique: true,
              multiEntry: false,
            },
          ],
        },
      },
      stores: {
        new_store: [{ key: 1, value: { key: 1, label: 'fresh' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const dbAfter = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    // Old store should be gone, new store should exist
    expect(dbAfter.objectStoreNames.contains('old_store')).toBe(false);
    expect(dbAfter.objectStoreNames.contains('new_store')).toBe(true);
    dbAfter.close();

    const records = await readAllFromStore(dbName, 'new_store');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ key: 1, label: 'fresh' });
  });

  it('handles backup with multiple stores and mixed key types', async () => {
    const dbName = uniqueDBName('mixed-keys');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        inline: { keyPath: 'id', autoIncrement: false, indexes: [] },
        outline: { keyPath: null, autoIncrement: false, indexes: [] },
        autoInc: { keyPath: 'id', autoIncrement: true, indexes: [] },
      },
      stores: {
        inline: [{ key: 'a', value: { id: 'a', data: 1 } }],
        outline: [{ key: 'ext-key', value: { data: 2 } }],
        autoInc: [{ key: 1, value: { id: 1, data: 3 } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const inlineRecords = await readAllFromStore(dbName, 'inline');
    expect(inlineRecords).toHaveLength(1);

    const outlineRecords = await readAllFromStore(dbName, 'outline');
    expect(outlineRecords).toHaveLength(1);
    expect(outlineRecords[0]!.key).toBe('ext-key');

    const autoIncRecords = await readAllFromStore(dbName, 'autoInc');
    expect(autoIncRecords).toHaveLength(1);
  });

  // ─── Selective restore via `storeNames` ────────────────────────────

  /** Open a database and report its version and store names. */
  async function describeDB(dbName: string): Promise<{ version: number; stores: string[] }> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const described = { version: db.version, stores: Array.from(db.objectStoreNames).sort() };
    db.close();
    return described;
  }

  /**
   * Backup with one store of durable user data and two derived cache
   * stores — the shape the `storeNames` option exists to serve.
   */
  function buildSelectiveBackup(): ExportFormat {
    return buildBackup({
      databaseVersion: 1,
      schema: {
        users: { keyPath: 'id', autoIncrement: false, indexes: [] },
        cache: { keyPath: 'id', autoIncrement: false, indexes: [] },
        logs: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        users: [
          { key: 1, value: { id: 1, name: 'Alice' } },
          { key: 2, value: { id: 2, name: 'Bob' } },
        ],
        cache: [{ key: 'c1', value: { id: 'c1', stale: true } }],
        logs: [{ key: 'l1', value: { id: 'l1', line: 'boot' } }],
      },
    });
  }

  it('"merge" with storeNames does not create the excluded stores', async () => {
    const dbName = uniqueDBName('selective-merge-no-create');

    // The database holds only the user-data store; the cache stores are absent.
    const db = await createTestDB(dbName, 1, [
      { name: 'users', keyPath: 'id', records: [{ value: { id: 1, name: 'Stale' } }] },
    ]);
    db.close();

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'merge',
      storeNames: ['users'],
    });

    // The excluded stores stay absent, and their absence does not bump the version.
    expect(await describeDB(dbName)).toEqual({ version: 1, stores: ['users'] });

    const users = await readAllFromStore(dbName, 'users');
    expect(users).toHaveLength(2);
    expect(users.map((r) => r.value)).toContainEqual({ id: 1, name: 'Alice' });
  });

  it('"merge" with storeNames leaves excluded stores that already exist untouched', async () => {
    const dbName = uniqueDBName('selective-merge');

    const db = await createTestDB(dbName, 1, [
      { name: 'users', keyPath: 'id', records: [{ value: { id: 1, name: 'Stale' } }] },
      { name: 'cache', keyPath: 'id', records: [{ value: { id: 'c1', stale: false } }] },
      { name: 'logs', keyPath: 'id', records: [] },
    ]);
    db.close();

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'merge',
      storeNames: ['users'],
    });

    // `users` is upserted from the backup...
    const users = await readAllFromStore(dbName, 'users');
    expect(users).toHaveLength(2);
    expect(users.map((r) => r.value)).toContainEqual({ id: 1, name: 'Alice' });

    // ...while the excluded stores keep exactly what they already had.
    const cache = await readAllFromStore(dbName, 'cache');
    expect(cache).toHaveLength(1);
    expect(cache[0]!.value).toEqual({ id: 'c1', stale: false });
    expect(await readAllFromStore(dbName, 'logs')).toHaveLength(0);
  });

  it('"overwrite" with storeNames recreates only the listed stores', async () => {
    const dbName = uniqueDBName('selective-overwrite');

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'overwrite',
      storeNames: ['users'],
    });

    // Overwrite rebuilds the database from the selected subset alone.
    expect(await describeDB(dbName)).toEqual({ version: 1, stores: ['users'] });
    expect(await readAllFromStore(dbName, 'users')).toHaveLength(2);
  });

  it('storeNames is equivalent to importing a pre-filtered backup envelope', async () => {
    const viaOption = uniqueDBName('selective-equivalence-option');
    const viaEnvelope = uniqueDBName('selective-equivalence-envelope');
    const full = buildSelectiveBackup();

    await importDB({
      dbName: viaOption,
      backupData: full,
      strategy: 'overwrite',
      storeNames: ['users', 'logs'],
    });

    // The envelope-reaching workaround the option is meant to replace.
    await importDB({
      dbName: viaEnvelope,
      strategy: 'overwrite',
      backupData: {
        ...full,
        schema: { users: full.schema.users!, logs: full.schema.logs! },
        stores: { users: full.stores.users!, logs: full.stores.logs! },
      },
    });

    expect(await describeDB(viaOption)).toEqual(await describeDB(viaEnvelope));
    expect(await readAllFromStore(viaOption, 'users')).toEqual(
      await readAllFromStore(viaEnvelope, 'users'),
    );
    expect(await readAllFromStore(viaOption, 'logs')).toEqual(
      await readAllFromStore(viaEnvelope, 'logs'),
    );
  });

  it('omitting storeNames restores every store in the backup', async () => {
    const dbName = uniqueDBName('selective-omitted');

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'overwrite',
    });

    expect(await describeDB(dbName)).toEqual({ version: 1, stores: ['cache', 'logs', 'users'] });
    expect(await readAllFromStore(dbName, 'users')).toHaveLength(2);
    expect(await readAllFromStore(dbName, 'cache')).toHaveLength(1);
    expect(await readAllFromStore(dbName, 'logs')).toHaveLength(1);
  });

  it('"overwrite" with an empty storeNames array yields an empty database', async () => {
    const dbName = uniqueDBName('selective-empty-overwrite');

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'overwrite',
      storeNames: [],
    });

    expect(await describeDB(dbName)).toEqual({ version: 1, stores: [] });
  });

  it('"merge" with an empty storeNames array changes nothing', async () => {
    const dbName = uniqueDBName('selective-empty-merge');

    const db = await createTestDB(dbName, 1, [
      { name: 'users', keyPath: 'id', records: [{ value: { id: 1, name: 'Stale' } }] },
      { name: 'cache', keyPath: 'id', records: [{ value: { id: 'c1', stale: false } }] },
    ]);
    db.close();

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'merge',
      storeNames: [],
    });

    // Nothing is selected, so no store is created — `logs` stays absent — and the
    // version is not bumped.
    expect(await describeDB(dbName)).toEqual({ version: 1, stores: ['cache', 'users'] });

    // Existing records are left exactly as they were.
    const users = await readAllFromStore(dbName, 'users');
    expect(users).toHaveLength(1);
    expect(users[0]!.value).toEqual({ id: 1, name: 'Stale' });

    const cache = await readAllFromStore(dbName, 'cache');
    expect(cache).toHaveLength(1);
    expect(cache[0]!.value).toEqual({ id: 'c1', stale: false });
  });

  it('storeNames entries missing from the backup are ignored', async () => {
    const dbName = uniqueDBName('selective-unknown');

    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'overwrite',
      storeNames: ['users', 'not_in_backup'],
    });

    expect(await describeDB(dbName)).toEqual({ version: 1, stores: ['users'] });
    expect(await readAllFromStore(dbName, 'users')).toHaveLength(2);
  });

  it('storeNames listing only unknown stores restores nothing and does not throw', async () => {
    const dbName = uniqueDBName('selective-all-unknown');

    await expect(
      importDB({
        dbName,
        backupData: buildSelectiveBackup(),
        strategy: 'overwrite',
        storeNames: ['not_in_backup'],
      }),
    ).resolves.toBeUndefined();

    expect(await describeDB(dbName)).toEqual({ version: 1, stores: [] });
  });

  it('duplicate storeNames entries do not insert records twice', async () => {
    const dbName = uniqueDBName('selective-duplicates');

    // `overwrite` inserts with `add()`, so a double pass would fail with a
    // ConstraintError rather than silently duplicating.
    await importDB({
      dbName,
      backupData: buildSelectiveBackup(),
      strategy: 'overwrite',
      storeNames: ['users', 'users'],
    });

    expect(await readAllFromStore(dbName, 'users')).toHaveLength(2);
  });
});

describe('importDB — onBeforeImport hook', () => {
  it('imports normally when no hook is provided', async () => {
    const dbName = uniqueDBName('hook-absent');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        users: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        users: [{ key: 1, value: { id: 1, name: 'Alice' } }],
      },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'users');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ id: 1, name: 'Alice' });
  });

  it('proceeds with the import when the hook returns true', async () => {
    const dbName = uniqueDBName('hook-true');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        users: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        users: [{ key: 1, value: { id: 1, name: 'Alice' } }],
      },
    });

    const onBeforeImport = vi.fn(() => true);

    await importDB({ dbName, backupData: backup, strategy: 'overwrite', onBeforeImport });

    expect(onBeforeImport).toHaveBeenCalledTimes(1);
    const records = await readAllFromStore(dbName, 'users');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ id: 1, name: 'Alice' });
  });

  it('aborts without writing or deleting when the hook returns false', async () => {
    const dbName = uniqueDBName('hook-false');

    // Pre-populate the database so we can prove the overwrite delete never ran.
    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Original1' } }, { value: { id: 2, name: 'Original2' } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 2,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 99, value: { id: 99, name: 'ShouldNotAppear' } }],
      },
    });

    const onBeforeImport = vi.fn(() => false);

    await importDB({ dbName, backupData: backup, strategy: 'overwrite', onBeforeImport });

    expect(onBeforeImport).toHaveBeenCalledTimes(1);

    // The original database and its data must be untouched.
    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.value)).toContainEqual({ id: 1, name: 'Original1' });
    expect(records.map((r) => r.value)).toContainEqual({ id: 2, name: 'Original2' });
  });

  it('aborts when the hook returns a promise resolving to false', async () => {
    const dbName = uniqueDBName('hook-async-false');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Original' } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 2,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 99, value: { id: 99, name: 'ShouldNotAppear' } }],
      },
    });

    const onBeforeImport = vi.fn(() => Promise.resolve(false));

    await importDB({ dbName, backupData: backup, strategy: 'overwrite', onBeforeImport });

    expect(onBeforeImport).toHaveBeenCalledTimes(1);
    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ id: 1, name: 'Original' });
  });

  it('receives a summary matching the backup contents', async () => {
    const dbName = uniqueDBName('hook-summary');

    const exportedAt = '2026-02-01T09:30:00.000Z';
    const backup = buildBackup({
      backupVersion: 1,
      databaseName: 'FatePoolsDB',
      databaseVersion: 3,
      exportedAt,
      schema: {
        portfolioPositions: { keyPath: 'id', autoIncrement: false, indexes: [] },
        portfolioTransactions: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        portfolioPositions: [
          { key: 1, value: { id: 1 } },
          { key: 2, value: { id: 2 } },
        ],
        portfolioTransactions: [{ key: 1, value: { id: 1 } }],
      },
    });

    let captured: ImportSummary | undefined;
    const onBeforeImport = vi.fn((summary: ImportSummary) => {
      captured = summary;
      return true;
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite', onBeforeImport });

    expect(captured).toBeDefined();
    expect(captured!.storeNames).toEqual(['portfolioPositions', 'portfolioTransactions']);
    expect(captured!.recordCounts).toEqual({
      portfolioPositions: 2,
      portfolioTransactions: 1,
    });
    expect(captured!.backupVersion).toBe(1);
    expect(captured!.databaseName).toBe('FatePoolsDB');
    expect(captured!.exportedAt).toBe(exportedAt);
  });

  it('summary reflects the storeNames selection, not the whole backup', async () => {
    const dbName = uniqueDBName('hook-summary-selective');

    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        users: { keyPath: 'id', autoIncrement: false, indexes: [] },
        cache: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        users: [
          { key: 1, value: { id: 1 } },
          { key: 2, value: { id: 2 } },
        ],
        cache: [{ key: 'c1', value: { id: 'c1' } }],
      },
    });

    let captured: ImportSummary | undefined;
    const onBeforeImport = vi.fn((summary: ImportSummary) => {
      captured = summary;
      return true;
    });

    await importDB({
      dbName,
      backupData: backup,
      strategy: 'overwrite',
      storeNames: ['users'],
      onBeforeImport,
    });

    expect(captured!.storeNames).toEqual(['users']);
    expect(captured!.recordCounts).toEqual({ users: 2 });
  });

  it('summary store names follow the schema, the stores importDB will create', async () => {
    const dbName = uniqueDBName('hook-summary-schema');

    // `cache` is in the schema but has no records (created empty). `orphan` has
    // records but no schema, so importDB never creates it — it must not appear.
    const backup = buildBackup({
      databaseVersion: 1,
      schema: {
        users: { keyPath: 'id', autoIncrement: false, indexes: [] },
        cache: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        users: [{ key: 1, value: { id: 1 } }],
        orphan: [{ key: 1, value: { id: 1 } }],
      },
    });

    let captured: ImportSummary | undefined;
    const onBeforeImport = vi.fn((summary: ImportSummary) => {
      captured = summary;
      return true;
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite', onBeforeImport });

    expect(captured!.storeNames).toEqual(['users', 'cache']);
    expect(captured!.recordCounts).toEqual({ users: 1, cache: 0 });
  });

  it('propagates the error and writes nothing when the hook throws', async () => {
    const dbName = uniqueDBName('hook-throws');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Original' } }],
      },
    ]);
    db.close();

    const backup = buildBackup({
      databaseVersion: 2,
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 99, value: { id: 99, name: 'ShouldNotAppear' } }],
      },
    });

    const onBeforeImport = () => {
      throw new Error('rejected by caller');
    };

    await expect(
      importDB({ dbName, backupData: backup, strategy: 'overwrite', onBeforeImport }),
    ).rejects.toThrow('rejected by caller');

    // The original database and its data must be untouched.
    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(1);
    expect(records[0]!.value).toEqual({ id: 1, name: 'Original' });
  });
});

describe('importDB — blocked "overwrite"', () => {
  it('leaves the database intact after the blocking connection closes', async () => {
    const dbName = uniqueDBName('blocked-overwrite');

    // An open connection that ignores versionchange, like another tab would
    const db = await createTestDB(dbName, 1, [
      {
        name: 'users',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Alice' } }],
      },
    ]);

    const backup = buildBackup({
      databaseVersion: 1,
      schema: { users: { keyPath: 'id', autoIncrement: false, indexes: [] } },
      stores: { users: [{ key: 2, value: { id: 2, name: 'Bob' } }] },
    });

    await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
      /blocked/,
    );

    // Closing the blocking connection must not let a queued delete run
    db.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const after = await exportDB({ dbName });
    // The aborted probe upgrade must not bump the version
    expect(after.databaseVersion).toBe(1);
    expect(Object.keys(after.schema)).toEqual(['users']);
    expect(after.stores['users']!.map((r) => r.value)).toEqual([{ id: 1, name: 'Alice' }]);
  });

  it('proceeds when the other connection closes itself on versionchange', async () => {
    const dbName = uniqueDBName('versionchange-close');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'users',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Alice' } }],
      },
    ]);
    // Well-behaved apps close their connection when another one needs to upgrade or delete
    db.onversionchange = () => db.close();

    const backup = buildBackup({
      databaseVersion: 1,
      schema: { users: { keyPath: 'id', autoIncrement: false, indexes: [] } },
      stores: { users: [{ key: 2, value: { id: 2, name: 'Bob' } }] },
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'users');
    expect(records.map((r) => r.value)).toEqual([{ id: 2, name: 'Bob' }]);
  });

  it('succeeds once the blocking connection is closed and the import is retried', async () => {
    const dbName = uniqueDBName('blocked-retry');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'users',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Alice' } }],
      },
    ]);

    const backup = buildBackup({
      databaseVersion: 1,
      schema: { users: { keyPath: 'id', autoIncrement: false, indexes: [] } },
      stores: { users: [{ key: 2, value: { id: 2, name: 'Bob' } }] },
    });

    await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
      /blocked/,
    );

    db.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });

    const records = await readAllFromStore(dbName, 'users');
    expect(records.map((r) => r.value)).toEqual([{ id: 2, name: 'Bob' }]);
  });

  it('waits instead of rejecting when a connection reopens after the check', async () => {
    const dbName = uniqueDBName('reopen-on-versionchange');

    const db = await createTestDB(dbName, 1, [
      {
        name: 'users',
        keyPath: 'id',
        records: [{ value: { id: 1, name: 'Alice' } }],
      },
    ]);

    // An app that closes on versionchange and reconnects at once. The reopened
    // connection is queued behind the import's check, so it is open again by
    // the time the import deletes the database, and it ignores versionchange.
    let reopened: IDBDatabase | undefined;
    db.onversionchange = () => {
      db.close();
      const request = indexedDB.open(dbName);
      request.onsuccess = () => {
        reopened = request.result;
      };
    };

    const backup = buildBackup({
      databaseVersion: 1,
      schema: { users: { keyPath: 'id', autoIncrement: false, indexes: [] } },
      stores: { users: [{ key: 2, value: { id: 2, name: 'Bob' } }] },
    });

    // Observe the real delete request, so the test checks the pending state
    // only after the delete has actually reported `blocked`.
    let markDeleteBlocked!: () => void;
    const deleteBlocked = new Promise<void>((resolve) => {
      markDeleteBlocked = resolve;
    });
    const originalDelete = indexedDB.deleteDatabase.bind(indexedDB);
    const deleteSpy = vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((name) => {
      const request = originalDelete(name);
      request.addEventListener('blocked', () => markDeleteBlocked());
      return request;
    });

    let outcome: { status: 'resolved' } | { status: 'rejected'; error: unknown } | undefined;
    const importing = importDB({ dbName, backupData: backup, strategy: 'overwrite' }).then(
      () => {
        outcome = { status: 'resolved' };
      },
      (error: unknown) => {
        outcome = { status: 'rejected', error };
      },
    );

    try {
      // An early rejection settles `importing` first instead of hanging here
      await Promise.race([deleteBlocked, importing]);
      expect(reopened).toBeDefined();
      // A blocked delete cannot be cancelled, so the import must not give up on it
      expect(outcome).toBeUndefined();
    } finally {
      reopened?.close();
      deleteSpy.mockRestore();
    }

    await importing;
    expect(outcome).toEqual({ status: 'resolved' });
    const records = await readAllFromStore(dbName, 'users');
    expect(records.map((r) => r.value)).toEqual([{ id: 2, name: 'Bob' }]);
  });
});

describe('importDB envelope validation', () => {
  async function seedThreeRecords(dbName: string): Promise<void> {
    const db = await createTestDB(dbName, 1, [
      {
        name: 'items',
        keyPath: 'id',
        records: [
          { value: { id: 1, name: 'One' } },
          { value: { id: 2, name: 'Two' } },
          { value: { id: 3, name: 'Three' } },
        ],
      },
    ]);
    db.close();
  }

  it('rejects missing schema under "overwrite" without deleting existing records', async () => {
    const dbName = uniqueDBName('val-missing-schema');
    await seedThreeRecords(dbName);

    const backup = {
      backupVersion: 1,
      databaseName: dbName,
      databaseVersion: 1,
      exportedAt: new Date().toISOString(),
      stores: {},
    } as unknown as ExportFormat;

    await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
      'Invalid backup: expected "schema" to be a plain object.',
    );

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(3);
  });

  it('rejects missing stores under "overwrite" without deleting existing records', async () => {
    const dbName = uniqueDBName('val-missing-stores');
    await seedThreeRecords(dbName);

    const backup = {
      backupVersion: 1,
      databaseName: dbName,
      databaseVersion: 1,
      exportedAt: new Date().toISOString(),
      schema: { items: { keyPath: 'id', autoIncrement: false, indexes: [] } },
    } as unknown as ExportFormat;

    await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
      'Invalid backup: expected "stores" to be a plain object.',
    );

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(3);
  });

  it.each([null, [], 'not-an-object'])(
    'rejects non-object schema (%p) under "overwrite" without deleting existing records',
    async (badSchema) => {
      const dbName = uniqueDBName('val-invalid-schema');
      await seedThreeRecords(dbName);

      const backup = buildBackup({
        schema: badSchema as unknown as ExportFormat['schema'],
        stores: {},
      });

      await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
        'Invalid backup: expected "schema" to be a plain object.',
      );

      const records = await readAllFromStore(dbName, 'items');
      expect(records).toHaveLength(3);
    },
  );

  it.each([null, [], 'not-an-object'])(
    'rejects non-object stores (%p) under "overwrite" without deleting existing records',
    async (badStores) => {
      const dbName = uniqueDBName('val-invalid-stores');
      await seedThreeRecords(dbName);

      const backup = buildBackup({
        schema: { items: { keyPath: 'id', autoIncrement: false, indexes: [] } },
        stores: badStores as unknown as ExportFormat['stores'],
      });

      await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
        'Invalid backup: expected "stores" to be a plain object.',
      );

      const records = await readAllFromStore(dbName, 'items');
      expect(records).toHaveLength(3);
    },
  );

  it('rejects unsupported backupVersion under "overwrite" and preserves existing records', async () => {
    const dbName = uniqueDBName('val-bad-backup-ver');
    await seedThreeRecords(dbName);

    const backup = buildBackup({
      backupVersion: 999,
      schema: { items: { keyPath: 'id', autoIncrement: false, indexes: [] } },
      stores: { items: [{ key: 99, value: { id: 99, name: 'Replaced' } }] },
    });

    await expect(importDB({ dbName, backupData: backup, strategy: 'overwrite' })).rejects.toThrow(
      'Invalid backup: unsupported backupVersion 999 (supported: 1).',
    );

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(3);
  });

  it.each([null, [], 'not-an-object'])(
    'rejects non-object backupData (%p) under "overwrite" and preserves existing records',
    async (badInput) => {
      const dbName = uniqueDBName('val-non-object');
      await seedThreeRecords(dbName);

      await expect(
        importDB({
          dbName,
          backupData: badInput as unknown as ExportFormat,
          strategy: 'overwrite',
        }),
      ).rejects.toThrow('Invalid backup: expected backupData to be a plain object.');

      const records = await readAllFromStore(dbName, 'items');
      expect(records).toHaveLength(3);
    },
  );

  it('rejects invalid envelope under "merge" and writes nothing', async () => {
    const dbName = uniqueDBName('val-merge-invalid');
    await seedThreeRecords(dbName);

    const backup = {
      backupVersion: 1,
      databaseName: dbName,
      databaseVersion: 1,
      exportedAt: new Date().toISOString(),
      schema: { items: { keyPath: 'id', autoIncrement: false, indexes: [] } },
    } as unknown as ExportFormat;

    await expect(importDB({ dbName, backupData: backup, strategy: 'merge' })).rejects.toThrow(
      'Invalid backup: expected "stores" to be a plain object.',
    );

    const records = await readAllFromStore(dbName, 'items');
    expect(records).toHaveLength(3);
  });

  it('does not invoke onBeforeImport when the envelope is invalid', async () => {
    const dbName = uniqueDBName('val-hook-not-called');
    const onBeforeImport = vi.fn(() => true);

    const backup = buildBackup({ backupVersion: 2 });

    await expect(
      importDB({
        dbName,
        backupData: backup,
        strategy: 'overwrite',
        onBeforeImport,
      }),
    ).rejects.toThrow('Invalid backup: unsupported backupVersion 2 (supported: 1).');

    expect(onBeforeImport).not.toHaveBeenCalled();
  });

  it('allows a store present in schema but absent from stores, and zero-store backups', async () => {
    const dbName = uniqueDBName('val-empty-stores');

    const backup = buildBackup({
      schema: {
        emptyStore: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {},
    });

    await importDB({ dbName, backupData: backup, strategy: 'overwrite' });
    expect(await readAllFromStore(dbName, 'emptyStore')).toEqual([]);

    const zeroDbName = uniqueDBName('val-zero-stores');
    await importDB({
      dbName: zeroDbName,
      backupData: buildBackup({ schema: {}, stores: {} }),
      strategy: 'overwrite',
    });
  });

  it('warns before overwrite when stores contains a store name missing from schema', async () => {
    const dbName = uniqueDBName('val-orphan-store-warn');
    await seedThreeRecords(dbName);

    const backup = buildBackup({
      schema: {
        items: { keyPath: 'id', autoIncrement: false, indexes: [] },
      },
      stores: {
        items: [{ key: 10, value: { id: 10, name: 'Imported' } }],
        orphan: [{ key: 1, value: { id: 1, name: 'Dropped' } }],
      },
    });

    const callOrder: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      callOrder.push('warn');
    });
    const onBeforeImport = vi.fn(() => {
      callOrder.push('onBeforeImport');
      return true;
    });

    try {
      await importDB({
        dbName,
        backupData: backup,
        strategy: 'overwrite',
        onBeforeImport,
      });

      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).toContain('orphan');
      expect(callOrder).toEqual(['warn', 'onBeforeImport']);

      const records = await readAllFromStore(dbName, 'items');
      expect(records).toHaveLength(1);
      expect(records[0]!.value).toEqual({ id: 10, name: 'Imported' });
    } finally {
      warn.mockRestore();
    }
  });
});
