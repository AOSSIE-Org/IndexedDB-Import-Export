import type { ExportFormat, ImportOptions, ImportSummary, StoreSchema } from '../types/index.js';
import { deserialize } from '../serialization/index.js';

/**
 * Build a stable {@link ImportSummary} from a backup envelope and the schema and
 * store subset that will actually be imported.
 *
 * Store names come from `schema` — the stores `importDB` will create — so the
 * summary lists exactly what will exist after the import, not what merely appears
 * in the backup records. Per-store counts come from `stores` (0 for a store the
 * schema creates but the records omit). Both are already narrowed to any
 * `storeNames` selection. The envelope-level metadata comes from `backupData`,
 * without exposing the raw {@link ExportFormat} to the caller.
 *
 * @param backupData - The parsed backup data, for the envelope-level metadata.
 * @param schema - The schema subset that will be created, after any selection.
 * @param stores - The store records that will be imported, after any selection.
 * @returns A summary describing what will be imported.
 */
function buildImportSummary(
  backupData: ExportFormat,
  schema: ExportFormat['schema'],
  stores: ExportFormat['stores'],
): ImportSummary {
  const storeNames = Object.keys(schema);
  const recordCounts: Record<string, number> = Object.create(null);

  for (const storeName of storeNames) {
    recordCounts[storeName] = stores[storeName]?.length ?? 0;
  }

  return {
    storeNames,
    recordCounts,
    backupVersion: backupData.backupVersion,
    databaseName: backupData.databaseName,
    exportedAt: backupData.exportedAt,
  };
}

/** Only an identical schema can be replaced in a normal readwrite transaction. */
function matchesSchema(db: IDBDatabase, schema: ExportFormat['schema']): boolean {
  const names = Object.keys(schema);
  if (
    names.length !== db.objectStoreNames.length ||
    names.some((name) => !db.objectStoreNames.contains(name))
  ) {
    return false;
  }
  if (!names.length) return true;
  const tx = db.transaction(names);
  return Object.entries(schema).every(([name, expected]) => {
    const store = tx.objectStore(name);
    if (
      store.autoIncrement !== expected.autoIncrement ||
      JSON.stringify(store.keyPath) !== JSON.stringify(expected.keyPath) ||
      store.indexNames.length !== expected.indexes.length
    ) {
      return false;
    }
    const indexes = new Map(expected.indexes.map((index) => [index.name, index]));
    return Array.from(store.indexNames).every((indexName) => {
      const index = store.index(indexName);
      const target = indexes.get(indexName);
      return (
        target !== undefined &&
        index.unique === target.unique &&
        index.multiEntry === target.multiEntry &&
        JSON.stringify(index.keyPath) === JSON.stringify(target.keyPath)
      );
    });
  });
}

/** Probe without committing a new empty database or changing the installed version. */
function inspectTarget(
  dbName: string,
  version: number,
  schema: ExportFormat['schema'],
): Promise<{ current: number; reuse: boolean }> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName);
    let fresh = false;
    request.onupgradeneeded = () => {
      fresh = true;
      request.transaction!.abort();
    };
    request.onerror = (event) => {
      if (fresh && request.error?.name === 'AbortError') {
        event.preventDefault();
        resolve({ current: 0, reuse: false });
      } else reject(request.error);
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        resolve({ current: db.version, reuse: db.version >= version && matchesSchema(db, schema) });
      } catch (err) {
        reject(err);
      } finally {
        db.close();
      }
    };
  });
}

/**
 * Rebuild the schema and write the records in one upgrade. For an identical schema
 * at an installed version, abort the upgrade as a lock check, then replace the
 * contents in a single transaction without invalidating version-pinned clients.
 */
async function overwriteDatabase(
  dbName: string,
  version: number,
  schema: ExportFormat['schema'],
  records: Record<string, DecodedRecord[]>,
): Promise<void> {
  const { current, reuse } = await inspectTarget(dbName, version, schema);
  const changed = new Error(`Database "${dbName}" changed during overwrite. Please retry.`);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(dbName, Math.max(current + 1, version));
    let blocked = false;
    let probe = false;
    let upgraded = false;
    let failure: unknown;
    request.onblocked = () => {
      blocked = true;
      reject(
        new Error(
          `Overwrite of database "${dbName}" blocked. Close other connections and try again.`,
        ),
      );
    };
    request.onupgradeneeded = (event) => {
      const tx = request.transaction!;
      // A blocked request remains queued after rejection. Never let it write later.
      if (blocked || event.oldVersion !== current) {
        failure = changed;
        tx.abort();
        return;
      }
      if (reuse) {
        probe = true;
        tx.abort();
        return;
      }
      // A queued write that fails later aborts the upgrade, and the open request
      // would then report only AbortError. Keep the write's own error.
      tx.onabort = () => {
        failure ??= tx.error;
      };
      try {
        const db = request.result;
        for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
        createStoresFromSchema(db, schema);
        upgraded = true;
        for (const name of Object.keys(schema)) {
          queueRecords(tx.objectStore(name), records[name] ?? [], 'overwrite');
        }
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    request.onerror = (event) => {
      if (probe && request.error?.name === 'AbortError') {
        event.preventDefault();
        resolve();
      } else reject(failure ?? request.error);
    };
    request.onsuccess = () => {
      request.result.close();
      if (upgraded) resolve();
      else reject(changed);
    };
  });
  if (!reuse) return;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName, current);
    request.onupgradeneeded = () => request.transaction!.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    if (!matchesSchema(db, schema)) throw changed;
    await writeStores(db, Object.keys(schema), records, 'overwrite');
  } finally {
    db.close();
  }
}

/**
 * Narrow a store-keyed record from the backup to the caller's `storeNames` selection.
 *
 * Used for both `schema` and `stores`, so a selection scopes structure and data
 * identically — the same subset a selective `exportDB()` would have produced.
 *
 * @param entries - A store-keyed record from the backup envelope.
 * @param selected - The selected store names, or `null` when the caller made no selection.
 * @returns The entries for the selected stores, or `entries` unchanged when there is no selection.
 */
function selectStores<T>(
  entries: Record<string, T>,
  selected: Set<string> | null,
): Record<string, T> {
  if (selected === null) {
    return entries;
  }

  return Object.fromEntries(Object.entries(entries).filter(([name]) => selected.has(name)));
}

/**
 * Create object stores and indexes based on the backup schema during an `onupgradeneeded` event.
 *
 * @param db - The IDBDatabase instance being upgraded.
 * @param schema - The schema definitions from the backup.
 */
function createStoresFromSchema(db: IDBDatabase, schema: Record<string, StoreSchema>): void {
  for (const [storeName, storeSchema] of Object.entries(schema)) {
    // An existing store in merge mode keeps its indexes and records.
    if (db.objectStoreNames.contains(storeName)) continue;
    const store = db.createObjectStore(storeName, {
      keyPath: storeSchema.keyPath ?? undefined,
      autoIncrement: storeSchema.autoIncrement,
    });

    // Create indexes on the newly created store
    for (const indexSchema of storeSchema.indexes) {
      store.createIndex(indexSchema.name, indexSchema.keyPath, {
        unique: indexSchema.unique,
        multiEntry: indexSchema.multiEntry,
      });
    }
  }
}

/** Open the current database, creating only missing stores for a merge. */
function openDatabaseForMerge(
  dbName: string,
  databaseVersion: number,
  schema: Record<string, StoreSchema>,
): Promise<IDBDatabase> {
  // Merge strategy: open at a higher version if new stores are needed
  return new Promise((resolve, reject) => {
    // First, probe the current version
    let existed = true;
    const probeRequest = indexedDB.open(dbName);

    probeRequest.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        existed = false;
        probeRequest.transaction?.abort();
      }
    };

    probeRequest.onsuccess = () => {
      const existingDb = probeRequest.result;
      const currentVersion = existingDb.version;
      const existingStoreNames = Array.from(existingDb.objectStoreNames);
      existingDb.close();

      // Check if we need to add any new stores
      const backupStoreNames = Object.keys(schema);
      const needsNewStores = backupStoreNames.some((name) => !existingStoreNames.includes(name));

      if (!needsNewStores) {
        // No structural changes needed — just open at the current version
        const openRequest = indexedDB.open(dbName, currentVersion);

        openRequest.onsuccess = () => resolve(openRequest.result);
        openRequest.onerror = () =>
          reject(new Error(`Failed to open database "${dbName}": ${String(openRequest.error)}`));
        openRequest.onblocked = () =>
          reject(
            new Error(
              `Database "${dbName}" open blocked. Close all other connections and try again.`,
            ),
          );
        return;
      }

      // Need to add stores — bump version by 1 to trigger onupgradeneeded
      const upgradeRequest = indexedDB.open(dbName, currentVersion + 1);

      upgradeRequest.onupgradeneeded = () => {
        const db = upgradeRequest.result;
        createStoresFromSchema(db, schema);
      };

      upgradeRequest.onsuccess = () => resolve(upgradeRequest.result);
      upgradeRequest.onerror = () =>
        reject(
          new Error(`Failed to upgrade database "${dbName}": ${String(upgradeRequest.error)}`),
        );
      upgradeRequest.onblocked = () =>
        reject(
          new Error(
            `Database "${dbName}" upgrade blocked. Close all other connections and try again.`,
          ),
        );
    };

    probeRequest.onerror = (event) => {
      event.preventDefault();
      if (!existed) {
        // If the database doesn't exist, create it with the backup's version and schema
        try {
          const createRequest = indexedDB.open(dbName, databaseVersion);

          createRequest.onupgradeneeded = () => {
            const db = createRequest.result;
            createStoresFromSchema(db, schema);
          };

          createRequest.onsuccess = () => resolve(createRequest.result);
          createRequest.onerror = () =>
            reject(
              new Error(`Failed to create database "${dbName}": ${String(createRequest.error)}`),
            );
          createRequest.onblocked = () => reject(new Error(`Database "${dbName}" create blocked.`));
        } catch (error) {
          reject(new Error(`Failed to create database "${dbName}": ${String(error)}`));
        }
      } else {
        reject(new Error(`Failed to probe database "${dbName}": ${String(probeRequest.error)}`));
      }
    };
  });
}

/** A backup record after its key and value have been decoded. */
interface DecodedRecord {
  key: unknown;
  value: unknown;
}

/**
 * Decode every selected record from its tagged representation.
 *
 * Reject malformed values before opening the database.
 *
 * @param stores - The selected serialized records, keyed by store name.
 * @returns The decoded records, keyed by store name.
 */
function decodeStores(
  stores: Record<string, Array<{ key: unknown; value: unknown }>>,
): Record<string, DecodedRecord[]> {
  const decoded: Record<string, DecodedRecord[]> = Object.create(null);
  for (const [storeName, records] of Object.entries(stores)) {
    decoded[storeName] = records.map((record) => ({
      key: deserialize(record.key),
      value: deserialize(record.value),
    }));
  }
  return decoded;
}

/**
 * Keep the serialized records of the named stores that the backup contains.
 *
 * @param stores - The selected serialized records, keyed by store name.
 * @param names - The stores to keep.
 * @returns The records of those stores, keyed by store name.
 */
function pickStores(
  stores: Record<string, Array<{ key: unknown; value: unknown }>>,
  names: string[],
): Record<string, Array<{ key: unknown; value: unknown }>> {
  const picked: Record<string, Array<{ key: unknown; value: unknown }>> = Object.create(null);
  for (const name of names) {
    const records = Object.prototype.hasOwnProperty.call(stores, name) ? stores[name] : undefined;
    if (records) picked[name] = records;
  }
  return picked;
}

/** Queue requests synchronously. Unhandled request errors abort the entire transaction. */
function queueRecords(
  store: IDBObjectStore,
  records: DecodedRecord[],
  strategy: 'overwrite' | 'merge',
): void {
  const method = strategy === 'merge' ? 'put' : 'add';
  for (const { key, value } of records) {
    if (store.keyPath !== null) store[method](value);
    else store[method](value, key as IDBValidKey);
  }
}

/** Resolve only after commit, and wait for rollback even for synchronous key errors. */
function writeStores(
  db: IDBDatabase,
  names: string[],
  records: Record<string, DecodedRecord[]>,
  strategy: 'overwrite' | 'merge',
): Promise<void> {
  if (!names.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    let failure: unknown;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Import transaction aborted'));
    try {
      for (const name of names) {
        const store = tx.objectStore(name);
        if (strategy === 'overwrite') store.clear();
        queueRecords(store, records[name] ?? [], strategy);
      }
    } catch (error) {
      failure = error;
      tx.abort();
    }
  });
}

/**
 * Import data from a JSON backup into an IndexedDB database.
 *
 * Supports two strategies:
 * - `"overwrite"` — Atomically replaces the selected schema and records.
 * - `"merge"` — Opens the existing database, creates any missing stores from the
 *   backup schema, and upserts records (add new, update existing by key).
 *
 * @param options - Import configuration.
 * @param options.dbName - The name of the target IndexedDB database.
 * @param options.backupData - The parsed ExportFormat JSON to import.
 * @param options.strategy - Either `"overwrite"` or `"merge"`.
 * @param options.storeNames - Optional list of store names to restore. If omitted, every store in
 *   the backup is restored. The selection scopes both schema and records, so an excluded store is
 *   never created: under `"merge"` an excluded store that is missing stays missing (and does not
 *   trigger a version bump), and under `"overwrite"` — which replaces the entire schema —
 *   an excluded store is absent afterwards even if it existed before.
 * @param options.onBeforeImport - Optional hook called with a summary of the backup (narrowed to
 *   any `storeNames` selection) before anything is written; return `false` to abort the import
 *   without writing or deleting any data.
 * @returns A promise that resolves when the import is complete, or resolves early without changes
 *   if `onBeforeImport` returns `false`.
 *
 * @example
 * ```typescript
 * // Merge: additive sync
 * await importDB({
 *   dbName: 'my-app-db',
 *   backupData: backup,
 *   strategy: 'merge',
 * });
 *
 * // Selective merge: restore user data and leave the derived cache stores alone,
 * // so the app refetches them rather than reviving a stale copy. The excluded
 * // stores are neither populated nor created.
 * await importDB({
 *   dbName: 'my-app-db',
 *   backupData: backup,
 *   strategy: 'merge',
 *   storeNames: ['portfolioPositions', 'portfolioTransactions'],
 * });
 *
 * // Overwrite: clean restore of the whole backup
 * await importDB({
 *   dbName: 'my-app-db',
 *   backupData: backup,
 *   strategy: 'overwrite',
 * });
 * ```
 */
export async function importDB(options: ImportOptions): Promise<void> {
  const { dbName, backupData, strategy, storeNames, onBeforeImport } = options;

  if (!Number.isSafeInteger(backupData.databaseVersion) || backupData.databaseVersion <= 0) {
    throw new Error(
      `Invalid backup database version: expected a positive safe integer, received ${String(backupData.databaseVersion)}.`,
    );
  }

  // A selection scopes the whole import. Narrowing the schema as well as the records
  // is what keeps a partial restore from quietly recreating the stores the caller
  // asked to leave out, and makes this equivalent to importing a backup that was
  // exported with the same `storeNames`.
  const selected = storeNames ? new Set(storeNames) : null;
  const schema = selectStores(backupData.schema, selected);
  const stores = selectStores(backupData.stores, selected);

  // The caller sees exactly the selected stores before any writes.
  if (onBeforeImport) {
    const proceed = await onBeforeImport(buildImportSummary(backupData, schema, stores));
    if (!proceed) {
      return;
    }
  }

  // Decode only the stores this import can write, so an entry that would never be
  // written cannot reject the restore. Schema stores are decoded before the database
  // is opened, which keeps a malformed value from deleting or upgrading anything.
  const decodedStores = decodeStores(pickStores(stores, Object.keys(schema)));
  if (strategy === 'overwrite') {
    return overwriteDatabase(dbName, backupData.databaseVersion, schema, decodedStores);
  }
  const db = await openDatabaseForMerge(dbName, backupData.databaseVersion, schema);
  try {
    const names = Object.keys(stores).filter((name) => db.objectStoreNames.contains(name));
    // A records-only entry is written only when the destination already has its store.
    const extra = names.filter(
      (name) => !Object.prototype.hasOwnProperty.call(decodedStores, name),
    );
    Object.assign(decodedStores, decodeStores(pickStores(stores, extra)));
    await writeStores(db, names, decodedStores, 'merge');
  } finally {
    db.close();
  }
}
