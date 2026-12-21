import { describe, it, expect, beforeEach, vi } from 'vitest';

const tracker = vi.hoisted(() => ({ inFlight: 0, maxInFlight: 0 }));

vi.mock('../src/serialization/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/serialization/index.js')>();

  return {
    ...actual,
    serializeAsync: async (value: unknown): Promise<unknown> => {
      tracker.inFlight += 1;
      tracker.maxInFlight = Math.max(tracker.maxInFlight, tracker.inFlight);

      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await actual.serializeAsync(value);
      } finally {
        tracker.inFlight -= 1;
      }
    },
  };
});

import { exportDB } from '../src/core/exporter.js';
import { setupFakeIDB, uniqueDBName, createTestDB } from './helpers/idb-helpers.js';

setupFakeIDB();

describe('exportDB record serialization', () => {
  beforeEach(() => {
    tracker.inFlight = 0;
    tracker.maxInFlight = 0;
  });

  it('bounds concurrent record serializations and preserves order', async () => {
    const dbName = uniqueDBName('bounded-serialization');
    const records = Array.from({ length: 100 }, (_, id) => ({ value: { id } }));
    const db = await createTestDB(dbName, 1, [{ name: 'items', keyPath: 'id', records }]);
    db.close();

    const result = await exportDB({ dbName });
    const ids = result.stores['items']!.map((record) => (record.value as { id: number }).id);

    expect(ids).toEqual(Array.from({ length: 100 }, (_, id) => id));
    expect(tracker.maxInFlight).toBeGreaterThan(1);
    expect(tracker.maxInFlight).toBeLessThanOrEqual(32);
  });
});
