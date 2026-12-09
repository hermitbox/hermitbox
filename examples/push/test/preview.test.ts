// SPDX-License-Identifier: AGPL-3.0-only
/** Which sandbox a push's preview starts from: the last version's, while
 * this host still has it and it was made from the image the commit runs in,
 * or a fresh one. */
import { describe, expect, test } from 'bun:test'
import { HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { forkSource, stillHere } from '../src/preview.ts'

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

describe('the version a push forks', () => {
  const here = host(async () => ({ id: 'sbx' }))
  const node = { from: 'node-image' }

  test('is the last one, made from the image this commit runs in', async () => {
    const last = { sandbox: 'sbx', image: 'node-image' }
    expect(await forkSource(here, last, node)).toEqual({ last })
  })

  test('is none when the commit runs in another image', async () => {
    const last = { sandbox: 'sbx', image: 'go-image' }
    const chosen = await forkSource(here, last, node)
    expect(chosen.last).toBeUndefined()
    expect(chosen.why).toContain('another image')
  })

  test('is none when the last version says no image', async () => {
    const chosen = await forkSource(here, { sandbox: 'sbx' }, node)
    expect(chosen.last).toBeUndefined()
  })

  test('is none when this host no longer has it', async () => {
    const gone = host(async () => {
      throw new HermitboxError(StatusCodes.NOT_FOUND, 'not_found', 'gone')
    })
    const last = { sandbox: 'sbx', image: 'node-image' }
    const chosen = await forkSource(gone, last, node)
    expect(chosen.last).toBeUndefined()
    expect(chosen.why).toContain('gone')
  })

  test('is none for a first push', async () => {
    expect(await forkSource(here, undefined, node)).toEqual({})
  })
})
