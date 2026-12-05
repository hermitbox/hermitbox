// SPDX-License-Identifier: Apache-2.0
/** Where the app builder listens and the password it asks for when hosted. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { hosting, MIN_PASSWORD_LENGTH, refuseUnsigned } from '../hosting.ts'

const PASSWORD = 'p'.repeat(MIN_PASSWORD_LENGTH)
const signed = (password: string) =>
  new Request('http://builder/', {
    headers: {
      authorization: `Basic ${Buffer.from(`anyone:${password}`).toString('base64')}`,
    },
  })

test('on its own machine it listens on loopback and asks for nothing', () => {
  expect(hosting({})).toEqual({ hostname: '127.0.0.1', port: 3210 })
  expect(hosting({ APP_BUILDER_PORT: '4000', PORT: '5000' }).port).toBe(4000)
  expect(hosting({ PORT: '5000' }).port).toBe(3210)
  expect(refuseUnsigned(new Request('http://builder/'))).toBeUndefined()
})

test('hosted, it listens on every address at the platform port', () => {
  const place = hosting({
    APP_BUILDER_PUBLIC_URL: 'https://builder.example',
    APP_BUILDER_PASSWORD: PASSWORD,
    PORT: '8080',
  })
  expect(place.hostname).toBe('0.0.0.0')
  expect(place.port).toBe(8080)
  expect(place.publicUrl?.host).toBe('builder.example')
})

test('hosted, it refuses to start without a long enough password', () => {
  expect(() =>
    hosting({ APP_BUILDER_PUBLIC_URL: 'https://builder.example' }),
  ).toThrow('APP_BUILDER_PASSWORD')
  expect(() =>
    hosting({
      APP_BUILDER_PUBLIC_URL: 'https://builder.example',
      APP_BUILDER_PASSWORD: PASSWORD.slice(1),
    }),
  ).toThrow('APP_BUILDER_PASSWORD')
})

test('hosted, every request needs the password', () => {
  const unsigned = refuseUnsigned(new Request('http://builder/'), PASSWORD)
  expect(unsigned?.status).toBe(StatusCodes.UNAUTHORIZED)
  expect(unsigned?.headers.get('www-authenticate')).toStartWith('Basic ')
  expect(refuseUnsigned(signed('wrong'), PASSWORD)?.status).toBe(
    StatusCodes.UNAUTHORIZED,
  )
  expect(refuseUnsigned(signed(PASSWORD), PASSWORD)).toBeUndefined()
})

test('open to anyone, Turnstile stands where the password would', () => {
  const place = hosting({
    APP_BUILDER_PUBLIC_URL: 'https://builder.example',
    APP_BUILDER_TURNSTILE_SITE_KEY: 'site',
    APP_BUILDER_HOSTNAME: '127.0.0.1',
  })
  expect(place.password).toBeUndefined()
  expect(place.hostname).toBe('127.0.0.1')
  expect(refuseUnsigned(new Request('http://builder/'), place.password)).toBe(
    undefined,
  )
})
