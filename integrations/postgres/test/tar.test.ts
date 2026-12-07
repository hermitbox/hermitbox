// SPDX-License-Identifier: Apache-2.0
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { untar } from '../src/tar.ts'

test("PGlite's pgvector bundle unpacks to its control file and library", () => {
  const archive = readFileSync(
    join(
      import.meta.dir,
      '../node_modules/@electric-sql/pglite/dist/vector.tar.gz',
    ),
  )
  const files = untar(Bun.gunzipSync(new Uint8Array(archive)))
  const control = files.get('share/postgresql/extension/vector.control')
  expect(new TextDecoder().decode(control)).toContain(
    "module_pathname = '$libdir/vector'",
  )
  const library = files.get('lib/postgresql/vector.so') as Uint8Array
  expect([...library.subarray(0, 4)]).toEqual([0, 0x61, 0x73, 0x6d])
})
