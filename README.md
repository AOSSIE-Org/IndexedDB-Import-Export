<!-- Don't delete it -->
<div name="readme-top"></div>

<!-- Organization Logo -->
<div align="center" style="display: flex; align-items: center; justify-content: center; gap: 16px;">
  <img alt="AOSSIE" src="public/aossie-logo.svg" width="175">
  <!-- TODO: Replace with project logo once available -->
  <!--  <img src="public/todo-project-logo.svg" width="175" /> -->
</div>

&nbsp;

<!-- Badges -->
<div align="center">

[![npm version](https://img.shields.io/npm/v/@aossie-org/idb-backup?style=for-the-badge&color=228B22)](https://www.npmjs.com/package/@aossie-org/idb-backup)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue?style=for-the-badge)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/AOSSIE-Org/IndexedDB-Import-Export/badge)](https://scorecard.dev/viewer/?uri=github.com/AOSSIE-Org/IndexedDB-Import-Export)

</div>

<!-- Organization/Project Social Handles -->
<p align="center">
<a href="https://x.com/aossie_org">
<img src="https://img.shields.io/twitter/follow/aossie_org" alt="X (formerly Twitter) Badge"/></a>
&nbsp;&nbsp;
<a href="https://discord.gg/hjUhu33uAn">
<img src="https://img.shields.io/discord/1022871757289422898?style=flat&logo=discord&logoColor=white&logoSize=auto&label=Discord&labelColor=5865F2&color=57F287" alt="Discord Badge"/></a>
&nbsp;&nbsp;
<a href="https://www.linkedin.com/company/aossie/">
  <img src="https://img.shields.io/badge/LinkedIn-black?style=flat&logo=LinkedIn&logoColor=white&logoSize=auto&color=0A66C2" alt="LinkedIn Badge"></a>
&nbsp;&nbsp;
<a href="https://www.youtube.com/@AOSSIE-Org">
  <img src="https://img.shields.io/youtube/channel/subscribers/UCKVVLbawY7Gej_3o2WKsoiA?style=flat&logo=youtube&logoColor=white%20&logoSize=auto&labelColor=FF0000&color=FF0000" alt="Youtube Badge"></a>
</p>

---

<div align="center">
<h1>@aossie-org/idb-backup</h1>
<p>A framework-agnostic, lightweight TypeScript library for exporting and importing IndexedDB databases via type-tagged JSON.</p>
</div>

---

## What is this?

`@aossie-org/idb-backup` provides a simple, portable way to **back up and restore IndexedDB databases** in the browser. It produces a self-describing JSON file that preserves data types that `JSON.stringify` normally corrupts — such as `Uint8Array`, `bigint`, and `Date`.

The library is designed to be **framework-agnostic**: it works in any browser environment and includes SSR safety guards for server-rendered frameworks like Next.js and Nuxt.

---

## Features

- **Generic JSON export format** : Structured `schema` + `stores` mapping for portable, human-readable backups
- **Type-tagged serialization** : Lossless round-trip for `Uint8Array`, `bigint`, `Date`, `ArrayBuffer`, typed arrays, `Set`, `Map`, and `RegExp` using a `__type` tag convention
- **Import strategies** : Choose between `"overwrite"` (fresh restore) or `"merge"` (additive sync with existing data)
- **SSR-safe** : Graceful no-op guards for server-side rendering environments
- **Dual output** : Ships both ESM and CJS bundles
- **Lightweight** : Uses the [`idb`](https://github.com/jakearchibald/idb) wrapper over the native IndexedDB API with no heavy dependencies

---

## Tech Stack

| Category   | Tools                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------- |
| Language   | TypeScript 5                                                                             |
| IndexedDB  | Native API + [`idb`](https://github.com/jakearchibald/idb) wrapper                       |
| Bundler    | [`tsup`](https://tsup.egoist.dev/) (ESM + CJS)                                           |
| Testing    | [`vitest`](https://vitest.dev/) + [`happy-dom`](https://github.com/nicedayfor/happy-dom) |
| Linting    | ESLint 9 + TypeScript ESLint                                                             |
| Formatting | Prettier                                                                                 |

---

## Architecture

```mermaid
graph TD
    A["@aossie-org/idb-backup"] --> B["src/core"]
    A --> C["src/serialization"]
    A --> D["src/types"]
    A --> E["src/utils"]

    B --> B1["exporter.ts — exportDB()"]
    B --> B2["importer.ts — importDB()"]
    B --> B3["migrations.ts — future schema migrations"]

    C --> C1["index.ts — serialize() / deserialize()"]

    D --> D1["index.ts — ExportFormat, TaggedValue, etc."]

    E --> E1["ssr.ts — isBrowser(), assertBrowser()"]
    E --> E2["file.ts — downloadJSON(), readFileAsJSON()"]
```

---

## Export Format

The library produces a self-describing JSON structure:

```json
{
  "backupVersion": 1,
  "databaseName": "my-app-db",
  "databaseVersion": 3,
  "exportedAt": "2025-06-01T12:00:00.000Z",
  "schema": {
    "messages": {
      "keyPath": "id",
      "autoIncrement": false,
      "indexes": [
        { "name": "by-timestamp", "keyPath": "timestamp", "unique": false, "multiEntry": false }
      ]
    }
  },
  "stores": {
    "messages": [
      {
        "key": "msg-001",
        "value": {
          "id": "msg-001",
          "payload": { "__type": "u8", "value": "SGVsbG8gV29ybGQ=" },
          "timestamp": { "__type": "date", "value": "2025-06-01T12:00:00.000Z" },
          "fee": { "__type": "bigint", "value": "1000000000000000000" }
        }
      }
    ]
  }
}
```

### Tagged Types

| Source Type                            | `__type`        | Serialized `value`                                                          |
| -------------------------------------- | --------------- | --------------------------------------------------------------------------- |
| `Uint8Array`                           | `"u8"`          | Base64-encoded string                                                       |
| `bigint`                               | `"bigint"`      | String representation                                                       |
| `Date`                                 | `"date"`        | ISO 8601 string                                                             |
| `ArrayBuffer`                          | `"buffer"`      | Base64-encoded string                                                       |
| Other typed arrays, `DataView`         | `"typed_array"` | `{ "type": "<name>", "data": "<base64>" }`                                  |
| `Set`                                  | `"set"`         | Array of serialized items                                                   |
| `Map`                                  | `"map"`         | Array of serialized `[key, value]` pairs                                    |
| `RegExp`                               | `"regex"`       | `{ "source": "...", "flags": "..." }`                                       |
| Plain object with its own `__type` key | `"object"`      | The object's serialized fields (escapes records that would look like a tag) |
| `NaN`, `Infinity`, `-Infinity`, `-0`   | `"number"`      | `"NaN"`, `"Infinity"`, `"-Infinity"` or `"-0"`                              |

All other JSON-safe values (strings, finite numbers, booleans, nulls, plain objects, arrays) pass through unchanged.

---

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) >= 20
- npm (ships with Node.js)

### Installation

1. **Clone the repository**

```bash
git clone https://github.com/AOSSIE-Org/IndexedDB-Import-Export.git
cd IndexedDB-Import-Export
```

2. **Install dependencies**

```bash
npm install
```

3. **Build the library**

```bash
npm run build
```

4. **Run tests**

```bash
npm test
```

### Available Scripts

| Script                 | Description                                                  |
| ---------------------- | ------------------------------------------------------------ |
| `npm run build`        | Bundle the library with tsup (ESM + CJS + type declarations) |
| `npm test`             | Run the test suite with Vitest                               |
| `npm run test:watch`   | Run tests in watch mode during development                   |
| `npm run lint`         | Lint source and test files with ESLint                       |
| `npm run format`       | Auto-format code with Prettier                               |
| `npm run format:check` | Check formatting without modifying files                     |

---

## Usage

> **Note:** The core API is under active development. The examples below show the intended usage once the feature PRs are merged.

### Export a Database

```typescript
import { exportDB } from '@aossie-org/idb-backup';

const backup = await exportDB({
  dbName: 'my-app-db',
  // Optional: export only specific stores
  storeNames: ['messages', 'contacts'],
});

console.log(JSON.stringify(backup, null, 2));
```

### Import a Database

```typescript
import { importDB } from '@aossie-org/idb-backup';

// Overwrite: delete existing data and restore from backup
await importDB({
  dbName: 'my-app-db',
  backupData: backup,
  strategy: 'overwrite',
});

// Merge: keep existing data and add/update from backup
await importDB({
  dbName: 'my-app-db',
  backupData: backup,
  strategy: 'merge',
});

// Selective restore: restore only the listed stores, leaving the rest of the
// database alone. Pairs naturally with 'merge'.
await importDB({
  dbName: 'my-app-db',
  backupData: backup,
  strategy: 'merge',
  storeNames: ['messages', 'contacts'],
});

// Inspect before importing: return false to abort with nothing written
await importDB({
  dbName: 'my-app-db',
  backupData: backup,
  strategy: 'overwrite',
  onBeforeImport: (summary) => {
    return confirm(
      `Restore ${summary.recordCounts.messages ?? 0} messages from ` +
        `${summary.databaseName}, exported ${summary.exportedAt}?`,
    );
  },
});
```

> **Note:** `storeNames` scopes both schema and records, mirroring `exportDB`. An excluded store is
> neither populated nor created, so importing with `storeNames` is equivalent to importing a backup
> that was exported with the same selection. Under `merge`, an excluded store that already exists is
> left untouched and one that is missing stays missing. Under `overwrite` — which deletes and
> recreates the database — an excluded store is **absent afterwards even if it existed before**, so
> prefer `merge` for a partial restore unless the selected stores are meant to be the whole
> database. Names not present in the backup are ignored, and an empty array selects nothing at all
> — no records restored and no stores created, so under `overwrite` the result is an empty database.

### Download as JSON File

```typescript
import { downloadJSON } from '@aossie-org/idb-backup';

downloadJSON(backup, 'my-backup.json');
```

### Read a JSON Backup File

```typescript
import { readFileAsJSON } from '@aossie-org/idb-backup';

const fileInput = document.querySelector<HTMLInputElement>('#file-input');
const file = fileInput!.files![0];
const backup = await readFileAsJSON(file);
```

---

## Repository Links

- [Main Repository](https://github.com/AOSSIE-Org/IndexedDB-Import-Export)
- [Issue Tracker](https://github.com/AOSSIE-Org/IndexedDB-Import-Export/issues)

---

## Development

Run the test suite (Vitest), linter, and format check before opening a PR:

```bash
npm test               # run the Vitest suite
npm run lint            # ESLint
npm run format:check     # Prettier check
```

This library has a single runtime dependency (`idb`) — discuss any new runtime dependency in an issue first; devDependencies for build/test tooling are fine. It ships both ESM and CJS builds with TypeScript declarations (via `tsup`), so avoid APIs that only work in one module format.

Post your PR and issue updates in the [#indexeddb-import-export channel](https://discord.com/channels/1022871757289422898/1509409386102259803) on Discord.

---

## Contributing

Please follow AOSSIE's [Contribution Guidelines](./CONTRIBUTING.md).

---

## Maintainers

See [MAINTAINERS.md](./MAINTAINERS.md) for the full list of Mentors and Maintainers for this repository.

---

## Privacy

The library collects no data, makes no network requests, and stores everything locally on the user's
device. See [PRIVACY.md](./PRIVACY.md) for details — including a note on the fact that exported
backups are plain, unencrypted JSON.

---

## License

This project is licensed under the **GNU General Public License v3.0**.
See the [LICENSE](LICENSE) file for details.

---

## Contributors

Thanks to everyone who has contributed to this project.

[![Contributors](https://contrib.rocks/image?repo=AOSSIE-Org/IndexedDB-Import-Export)](https://github.com/AOSSIE-Org/IndexedDB-Import-Export/graphs/contributors)

&copy; 2025 AOSSIE
