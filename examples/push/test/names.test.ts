// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Tests the remote names, the remote paths Git asks for and the preview
 * hostnames under the demo's host. Not for how a request is routed
 * (`worker.ts`).
 */
import { describe, expect, test } from 'bun:test'
import {
  isName,
  previewUrl,
  readPreviewHost,
  readRemotePath,
  suggestName,
} from '../src/names.ts'

describe('remote names', () => {
  test('take lower-case letters, digits and single hyphens', () => {
    expect(isName('quiet-otter-4821')).toBe(true)
    expect(isName('ab')).toBe(false)
    expect(isName('a--b')).toBe(false)
    expect(isName('-abc')).toBe(false)
    expect(isName('a'.repeat(41))).toBe(false)
  })

  test('never end like a version', () => {
    expect(isName('shop-v2')).toBe(false)
    expect(isName('shop-v2x')).toBe(true)
  })

  test('a suggested name is a name', () => {
    for (let i = 0; i < 50; i++) expect(isName(suggestName())).toBe(true)
  })
})

describe('push paths', () => {
  test('read the name and what follows it', () => {
    expect(readRemotePath('/Shop.git/info/refs')).toEqual({
      name: 'shop',
      rest: '/info/refs',
    })
    expect(readRemotePath('/shop/git-receive-pack')).toEqual({
      name: 'shop',
      rest: '/git-receive-pack',
    })
    expect(readRemotePath('/shop')).toEqual({ name: 'shop', rest: '' })
    expect(readRemotePath('/x/info/refs')).toBeUndefined()
  })
})

describe('preview hosts', () => {
  const base = 'push.example.dev'

  test('name a version, or the newest', () => {
    expect(readPreviewHost(`shop-v3.${base}`, base)).toEqual({
      name: 'shop',
      version: 3,
    })
    expect(readPreviewHost(`shop.${base}`, base)).toEqual({
      name: 'shop',
      version: 0,
    })
  })

  test('are one label under the base', () => {
    expect(readPreviewHost(base, base)).toBeUndefined()
    expect(readPreviewHost(`a.shop.${base}`, base)).toBeUndefined()
    expect(readPreviewHost('shop.example.dev', base)).toBeUndefined()
  })

  test('read back what previewUrl writes', () => {
    const url = new URL(previewUrl('https:', base, 'shop', 2))
    expect(url.href).toBe(`https://shop-v2.${base}/`)
    expect(readPreviewHost(url.host, base)).toEqual({
      name: 'shop',
      version: 2,
    })
  })
})
