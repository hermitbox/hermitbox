// SPDX-License-Identifier: AGPL-3.0-only
/** The server preset's storage images: where each comes from, and the pull that falls back. */
import { expect, test } from 'bun:test'
import { localStorageImage } from '../src/up-storage-image.ts'
import { container, STORAGE_IMAGES } from '../src/up-units.ts'

const [mirror, hub] = STORAGE_IMAGES.postgres

test('Postgres comes from the mirror or Docker Hub, by the same index digest', () => {
  expect(mirror).toStartWith('mirror.gcr.io/library/postgres:17.12-alpine@')
  expect(hub as string).toBe(mirror.replace('mirror.gcr.io/', 'docker.io/'))
  expect(container('postgres', '/usr/bin/docker', hub)).toContain(
    ` --entrypoint /bin/sh ${hub} -c `,
  )
})

test('an image Docker holds is kept, whichever registry gave it', async () => {
  const pulls: string[][] = []
  const image = await localStorageImage(
    'postgres',
    'docker',
    async (args) => {
      pulls.push(args)
    },
    { holds: (image) => image === hub },
  )
  expect(image).toBe(hub)
  expect(pulls).toEqual([])
})

test("the mirror's quota sends the pull to Docker Hub", async () => {
  const pulls: string[] = []
  const image = await localStorageImage(
    'postgres',
    'docker',
    async (args) => {
      const pulled = args.at(-1) as string
      pulls.push(pulled)
      if (pulled === mirror) throw new Error('docker failed: toomanyrequests')
    },
    { holds: () => false, waits: [] },
  )
  expect(image).toBe(hub)
  expect(pulls).toEqual([mirror, hub])
})

test('pulls are asked again after a wait, then given up with the last answer', async () => {
  let asked = 0
  const refused = localStorageImage(
    'postgres',
    'docker',
    async () => {
      asked++
      throw new Error(`docker failed: answer ${asked}`)
    },
    { holds: () => false, waits: [1, 1] },
  )
  await expect(refused).rejects.toThrow('answer 6')
  expect(asked).toBe(6)
})
