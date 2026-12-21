import type { ExportFormat, ExportOptions, IndexSchema, StoreSchema } from '../types/index.js';
import { serializeAsync, BACKUP_VERSION } from '../serialization/index.js';

/**
 * Extract the schema for a single object store, including all its indexes.
 *
 * @param store - The IDBObjectStore to extract the schema from.
 * @returns The store schema definition.
 */
function extractStoreSchema(store: IDBObjectStore): StoreSchema {
  const indexes: IndexSchema[] = [];

  const indexNames = Array.from(store.indexNames);

  for (const indexName of indexNames) {
    const index = store.index(indexName);
    indexes.push({
      name: index.name,
      keyPath: index.keyPath,
      unique: index.unique,
      multiEntry: index.multiEntry,
    });
  }

  return {
    keyPath: store.keyPath,
    autoIncrement: store.autoIncrement,
    indexes,
  };
}

/**
 * Maximum number of records serialized concurrently within a single store.
 *
 * Serialization can read Blob and File bytes asynchronously. Bounding the
 * number of records in flight keeps an attachment-heavy store from holding
 * every blob buffer in memory at once.
 */
const SERIALIZE_CONCURRENCY = 32;

/**
 * Serialize records in bounded batches while preserving cursor order.
 *
 * @param records - Records collected from the object store cursor.
 * @returns A promise that resolves to serialized records in the original order.
 */
async function serializeRecords(
  records: Array<{ key: unknown; value: unknown }>,
): Promise<Array<{ key: unknown; value: unknown }>> {
  const serialized: Array<{ key: unknown; value: unknown }> = [];

  for (let i = 0; i < records.length; i += SERIALIZE_CONCURRENCY) {
    const batch = records.slice(i, i + SERIALIZE_CONCURRENCY);
    serialized.push(
      ...(await Promise.all(
        batch.map(async (record) => ({
          key: await serializeAsync(record.key),
          value: await serializeAsync(record.value),
        })),
      )),
    );
  }

  return serialized;
}

/**
 * Read all records from an object store using a cursor.
 *
 * Records are collected first, then serialized in bounded batches with
 * type-tagged serialization so non-JSON-safe types (Uint8Array, bigint, Date,
 * Blob, File) are preserved. Blob and File bytes are read asynchronously,
 * which is why serialization happens after the cursor has finished.
 *
 * @param store - The IDBObjectStore to read records from.
 * @returns A promise that resolves to an array of serialized records.
 */
function readAllRecords(store: IDBObjectStore): Promise<Array<{ key: unknown; value: unknown }>> {
  return new Promise((resolve, reject) => {
    const records: Array<{ key: unknown; value: unknown }> = [];
    const request = store.openCursor();

    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        records.push({ key: cursor.primaryKey, value: cursor.value });
        cursor.continue();
        return;
      }

      void serializeRecords(records).then(resolve, reject);
    };

    request.onerror = () => {
      reject(
        new Error(`Failed to read records from store "${store.name}": ${String(request.error)}`),
      );
    };
  });
}

/**
 * Open an IndexedDB database by name.
 *
 * @param dbName - The name of the database to open.
 * @returns A promise that resolves to the opened IDBDatabase instance.
 */
function openDatabase(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let existed = true;
    const request = indexedDB.open(dbName);

    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        existed = false;
        request.transaction?.abort();
      }
    };

    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onerror = (event) => {
      event.preventDefault();
      if (!existed) {
        reject(new Error(`Database "${dbName}" does not exist`));
      } else {
        reject(new Error(`Failed to open database "${dbName}": ${String(request.error)}`));
      }
    };
  });
}

/**
 * Export an IndexedDB database to the generic JSON backup format.
 *
 * Opens the specified database, extracts the schema for each object store,
 * reads all records (with type-tagged serialization), and returns the
 * complete ExportFormat envelope.
 *
 * @param options - Export configuration.
 * @param options.dbName - The name of the IndexedDB database to export.
 * @param options.storeNames - Optional list of store names to export. If omitted, all stores are exported.
 * @returns A promise that resolves to the ExportFormat JSON object.
 *
 * @example
 * ```typescript
 * const backup = await exportDB({ dbName: 'my-app-db' });
 * console.log(JSON.stringify(backup, null, 2));
 * ```
 */
export async function exportDB(options: ExportOptions): Promise<ExportFormat> {
  const { dbName, storeNames } = options;

  const db = await openDatabase(dbName);

  try {
    // Determine which stores to export
    const allStoreNames = Array.from(db.objectStoreNames);
    const targetStores = storeNames
      ? [...new Set(storeNames.filter((name) => allStoreNames.includes(name)))]
      : allStoreNames;

    if (targetStores.length === 0) {
      // Return an empty export if no stores match
      return {
        backupVersion: BACKUP_VERSION,
        databaseName: db.name,
        databaseVersion: db.version,
        exportedAt: new Date().toISOString(),
        schema: {},
        stores: {},
      };
    }

    // Open a single read-only transaction across all target stores
    const transaction = db.transaction(targetStores, 'readonly');
    const schema: Record<string, StoreSchema> = {};
    const stores: Record<string, Array<{ key: unknown; value: unknown }>> = {};

    // Process each store: extract schema and read records
    const storePromises = targetStores.map(async (storeName) => {
      const store = transaction.objectStore(storeName);
      schema[storeName] = extractStoreSchema(store);
      stores[storeName] = await readAllRecords(store);
    });

    await Promise.all(storePromises);

    return {
      backupVersion: BACKUP_VERSION,
      databaseName: db.name,
      databaseVersion: db.version,
      exportedAt: new Date().toISOString(),
      schema,
      stores,
    };
  } finally {
    db.close();
  }
}
