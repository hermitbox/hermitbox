// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Opens a PGlite database on a data directory. PGlite's WebAssembly module and file bundle are
 * imported as files, so `bun build --compile` carries them inside the hermitbox binary and
 * nothing is downloaded or installed to run a database. Not for serving it (`db-serve.ts`).
 */
import { PGlite } from '@electric-sql/pglite'
// The package's exports map hides these, so they are imported by path from the CLI's own copy.
import dataPath from '../node_modules/@electric-sql/pglite/dist/pglite.data' with {
  type: 'file',
}
import wasmPath from '../node_modules/@electric-sql/pglite/dist/pglite.wasm' with {
  type: 'file',
}

let assets: Promise<{ wasmModule: WebAssembly.Module; fsBundle: Blob }>

function load() {
  assets ??= (async () => ({
    wasmModule: await WebAssembly.compile(
      await Bun.file(wasmPath).arrayBuffer(),
    ),
    fsBundle: new Blob([await Bun.file(dataPath).arrayBuffer()]),
  }))()
  return assets
}

/** Opens (and on first use creates) the database in `dir`. `from` seeds a new one from a
 * tarball another database's `dumpDataDir` made. */
export async function openDatabase(dir: string, from?: Blob) {
  return PGlite.create(dir, {
    ...(await load()),
    ...(from ? { loadDataDir: from } : {}),
  })
}
