// SPDX-License-Identifier: AGPL-3.0-only
/** The release image's start: its public address from the environment, a state directory it
 * can't own refused with what to change, and the node configuration it writes again each time,
 * keeping the free-disk floor a person set in it. */
import { expect, test } from 'bun:test'
import { chownSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  capacitySection,
  credentials,
  HOST_PROBLEMS,
  publicOrigin,
} from '../../deploy/image-state.ts'

test('a free-disk floor set in the node configuration is kept when the next start writes it', () => {
  const reserved = { memoryMb: 512, cpuMillis: 250 }
  const first = capacitySection(undefined, reserved)
  expect(Bun.TOML.parse(first)).toEqual({
    capacity: { reserved_memory_mb: 512, reserved_cpu_millis: 250 },
  })
  // What `hermitbox doctor` says to do when the disk is under the floor.
  const edited = `runtime = "process"\n${first}\nmin_free_disk_mb = 1024\n[wasm]\n`
  expect(Bun.TOML.parse(capacitySection(edited, reserved))).toEqual({
    capacity: {
      reserved_memory_mb: 512,
      reserved_cpu_millis: 250,
      min_free_disk_mb: 1024,
    },
  })
  // The container tier measures no reserves, and the floor still has its section.
  expect(Bun.TOML.parse(capacitySection(edited))).toEqual({
    capacity: { min_free_disk_mb: 1024 },
  })
  expect(capacitySection(undefined)).toBe('')
  for (const broken of [
    '[capacity]\nmin_free_disk_mb = -1\n',
    '[capacity]\nmin_free_disk_mb = "1024"\n',
    'not toml = = =',
  ])
    expect(capacitySection(broken)).toBe('')
})

test('an empty public URL is unset, as a platform form leaves it', () => {
  expect(publicOrigin({ HERMITBOX_PUBLIC_URL: '' }, 8080)).toBe(
    'http://127.0.0.1:8080',
  )
  expect(
    publicOrigin(
      { HERMITBOX_PUBLIC_URL: ' ', RENDER_EXTERNAL_URL: 'https://a.example' },
      8080,
    ),
  ).toBe('https://a.example')
  expect(
    publicOrigin({ RAILWAY_PUBLIC_DOMAIN: '', FLY_APP_NAME: 'box' }, 8080),
  ).toBe('https://box.fly.dev')
  expect(
    publicOrigin({ HERMITBOX_PUBLIC_URL: 'https://sandboxes.example.com' }, 1),
  ).toBe('https://sandboxes.example.com')
})

test('a public URL that is not an origin is refused without repeating it', () => {
  for (const value of [
    'not a url',
    'https://user:secret@sandboxes.example.com',
    'https://sandboxes.example.com/path',
  ]) {
    let refused: unknown
    try {
      publicOrigin({ HERMITBOX_PUBLIC_URL: value }, 8080)
    } catch (error) {
      refused = error
    }
    expect(refused).toBeInstanceOf(Error)
    expect((refused as { code?: string }).code).toBe('INVALID_PUBLIC_URL')
    expect(HOST_PROBLEMS).toContain('INVALID_PUBLIC_URL')
    expect((refused as Error).message).not.toContain('secret')
  }
})

test('a state directory another uid owns is refused with that uid and what to run', async () => {
  const self = process.getuid?.()
  // Root gets a directory of uid 1000; anyone else, root's own /, which credentials() refuses
  // before it writes anything.
  const root =
    self === 0 ? mkdtempSync(join(tmpdir(), 'hermitbox-state-')) : '/'
  const owner = self === 0 ? 1000 : 0
  try {
    if (self === 0) chownSync(root, owner, owner)
    let refused: unknown
    try {
      await credentials(root)
    } catch (error) {
      refused = error
    }
    expect((refused as { code?: string }).code).toBe('UNSAFE_STATE')
    expect(HOST_PROBLEMS).toContain('UNSAFE_STATE')
    const message = (refused as Error).message
    expect(message).toContain(root)
    expect(message).toContain(`uid ${owner}`)
    expect(message).toContain(`--user ${owner}`)
  } finally {
    if (self === 0) rmSync(root, { recursive: true, force: true })
  }
})

test('fresh image state generates independent operator, provider seal and secrets keys', async () => {
  const { writeFileSync } = await import('node:fs')
  const { privateDirectory } = await import('../../deploy/local-layout.ts')
  const root = mkdtempSync(join(tmpdir(), 'hermitbox-fresh-state-'))
  try {
    const first = await credentials(root)
    expect(first.providerSealKey).toBeTruthy()
    expect(first.providerSealKey).not.toBe(first.operator)
    expect(first.secrets).toBeTruthy()
    expect(first.secrets).not.toBe(first.providerSealKey)
    expect(first.archiveKeys).toMatch(/^AGE-SECRET-KEY-PQ-1/)
    expect(await credentials(root)).toEqual(first)

    // Pre-existing credentials without providerSealKey or archiveKeys keep working; archiveKeys is backfilled once.
    const credPath = join(privateDirectory(root), 'credentials.json')
    const {
      providerSealKey: _dropped,
      archiveKeys: _droppedArchive,
      ...legacy
    } = first
    writeFileSync(credPath, JSON.stringify(legacy), { mode: 0o600 })
    const loaded = await credentials(root)
    expect(loaded.providerSealKey).toBeUndefined()
    expect(loaded.operator).toBe(first.operator)
    expect(loaded.archiveKeys).toMatch(/^AGE-SECRET-KEY-PQ-1/)
    expect((await credentials(root)).archiveKeys).toBe(loaded.archiveKeys)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
