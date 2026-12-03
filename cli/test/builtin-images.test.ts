// SPDX-License-Identifier: AGPL-3.0-only
/** A server's default image allowlist admits every built-in template `template create` makes. */
import { expect, test } from 'bun:test'
import { BUILTIN_TEMPLATES, builtinTemplate } from '../src/builtin-template.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

test('the server default allowlist admits each built-in template image', () => {
  for (const vm of [false, true]) {
    const allowed = defaultAllowedImages(vm)
    for (const name of BUILTIN_TEMPLATES) {
      const from = builtinTemplate(name)?.from
      if (!from) throw new Error(`No image for ${name}`)
      expect(allowed.some((prefix) => from.startsWith(prefix))).toBe(true)
    }
  }
})

test('each built-in prefix ends where a tag starts, as hermitboxd requires', () => {
  for (const prefix of defaultAllowedImages(false))
    expect(/[/:@]$/.test(prefix) || prefix.includes('@sha256:')).toBe(true)
})
