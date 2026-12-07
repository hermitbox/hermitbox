// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from 'bun:test'
import { HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { stillHere } from '../src/preview.ts'

const host = (answer: () => Promise<unknown>) =>
  ({ sandbox: answer }) as unknown as Parameters<typeof stillHere>[0]

describe('the last preview', () => {
  test('is forked when this host still has it', async () => {
    expect(
      await stillHere(
        host(async () => ({ id: 'sbx' })),
        'sbx',
      ),
    ).toBe(true)
  })

  test('is not, when this host never had it or deleted it', async () => {
    const gone = host(async () => {
      throw new HermitboxError(StatusCodes.NOT_FOUND, 'not_found', 'gone')
    })
    expect(await stillHere(gone, 'sbx-old-host')).toBe(false)
  })

  test('any other failure is not read as gone', async () => {
    const down = host(async () => {
      throw new HermitboxError(StatusCodes.SERVICE_UNAVAILABLE, 'down', 'down')
    })
    await expect(stillHere(down, 'sbx')).rejects.toThrow('down')
  })
})
