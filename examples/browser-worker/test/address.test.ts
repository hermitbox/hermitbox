// SPDX-License-Identifier: Apache-2.0
/** The page address policy refuses what isn't a public http or https address, before any fetch. */
import { expect, test } from 'bun:test'
import { pageAddress } from '../src/address.ts'

const refused = (input: unknown) => {
  const verdict = pageAddress(input)
  return 'refused' in verdict ? verdict.refused : undefined
}

test('public http and https addresses pass', () => {
  for (const url of [
    'https://example.com/',
    'http://example.com:8080/path?q=1',
    'https://93.184.215.14/',
    'https://[2606:4700::1111]/',
  ])
    expect(refused(url)).toBeUndefined()
})

test('loopback, private, link-local and reserved addresses are refused, however written', () => {
  for (const url of [
    'http://127.0.0.1/',
    'http://127.8.9.10:3000/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://0.0.0.0/',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://224.0.0.1/',
    'http://255.255.255.255/',
    'http://[::1]/',
    'http://[::]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::a00:1]/',
    'http://[2001:db8::1]/',
    'http://[2001::1]/',
    'http://[2002:7f00:1::]/',
  ])
    expect(refused(url)).toContain('is not a public address')
  expect(refused('http://172.32.0.1/')).toBeUndefined()
  expect(refused('http://[2002:5db8:d70e::1]/')).toBeUndefined()
})

test('local host names are refused', () => {
  for (const url of [
    'http://localhost/',
    'http://LOCALHOST:8080/',
    'http://api.localhost/',
    'http://printer.local/',
    'http://db.internal/',
    'http://router.home.arpa/',
    'http://intranet/',
    'http://localhost./',
  ])
    expect(refused(url)).toContain('names a local host')
})

test('other schemes, credentials and non-URLs are refused', () => {
  expect(refused('ftp://example.com/')).toBe('url must use http or https')
  expect(refused('file:///etc/passwd')).toBe('url must use http or https')
  expect(refused('https://user:pass@example.com/')).toBe(
    'url must not carry credentials',
  )
  expect(refused('not a url')).toBe('url is not a valid URL')
  expect(refused(42)).toBe('url must be a string')
})
