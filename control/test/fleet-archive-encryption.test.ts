// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Postgres-backed fleet archive encryption lifecycle tests: encrypted upload and move exports,
 * silent downgrade refusal, strict/auto node capability checks, restore file-key unwrapping,
 * and decrypted fallback exports.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { Encrypter } from 'age-encryption'
import { sql } from 'drizzle-orm'
import {
  ARCHIVE_ENCRYPTION_ALGORITHM,
  ArchiveKeyRing,
  ENCRYPTED_ARCHIVE_FORMAT,
  ENCRYPTED_ARCHIVES_FEATURE,
  generateArchiveKey,
} from '../src/archive-keys.ts'
import { FleetStore } from '../src/archive-transport.ts'
import { Archives } from '../src/archives.ts'
import type { FleetCa } from '../src/ca.ts'
import type { Db } from '../src/database.ts'
import { encodeSnapshot } from '../src/handle.ts'
import { Ledger } from '../src/ledger.ts'
import { heartbeat } from '../src/registry.ts'
import { rows } from '../src/sql.ts'
import { Transfers } from '../src/transfers.ts'
import type { ExportResponse } from '../src/wire.ts'
import { MemoryStore } from './memory-store.ts'
import {
  beat,
  capacity,
  type EnrolledNode,
  enrollNode,
  freshDatabase,
  hasDatabase,
  registryOptions,
  testCa,
} from './nodes.ts'

describe.skipIf(!hasDatabase)('fleet archive encryption', () => {
  let db: Db
  let drop: () => Promise<void>
  let ca: FleetCa
  let store: MemoryStore
  let fleetStore: FleetStore
  let ring: ArchiveKeyRing
  let seq = 0

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase())
    ca = await testCa()
    store = new MemoryStore()
    await store.start()
    fleetStore = new FleetStore(store, 'test')
    ring = await ArchiveKeyRing.fromIdentities([await generateArchiveKey()])
  })

  afterAll(async () => {
    store?.close()
    await drop?.()
  })

  async function addNode(
    name: string,
    features: string[],
  ): Promise<EnrolledNode> {
    const node = await enrollNode(db, ca, name, { region: 'eu' })
    await heartbeat(
      db,
      registryOptions(),
      node.id,
      node.sha,
      beat(node, 's', ++seq, [], {
        features,
        capacity: capacity({ allocatableMemoryMb: 4096 }),
      }),
    )
    return node
  }

  test('uploads encrypted snapshots, refuses silent format downgrade, unwraps on restore, and decrypts export fallback', async () => {
    const node = await addNode('enc-node', [
      'placement-epochs',
      'data-transfer',
      'local-snapshots',
      ENCRYPTED_ARCHIVES_FEATURE,
    ])
    const legacyNode = await addNode('legacy-node', [
      'placement-epochs',
      'data-transfer',
      'local-snapshots',
    ])

    const archiveId = randomUUID()
    const workload = 'box-enc'
    await db.execute(sql`
      INSERT INTO fleet_archives (id, workload, purpose, epoch, node_id, local_id, status, consistency, captured_at)
      VALUES (${archiveId}, ${workload}, 'snapshot', 1, ${node.id}, ${archiveId}, 'local', 'stopped', now())`)

    const plaintext = Buffer.from('synthetic-tar-gz-archive-payload')
    const plaintextSha = createHash('sha256').update(plaintext).digest('hex')
    let forceDowngrade = false

    const archives = new Archives({
      db,
      api: {
        view: async () => {
          throw new Error('unused')
        },
        snapshot: async () => {
          throw new Error('unused')
        },
        dropSnapshot: async () => ({}),
      },
      store: fleetStore,
      suspectSeconds: 60,
      archiveKeys: ring,
      log: () => undefined,
    })

    const sendMock = async (
      _n: unknown,
      _path: string,
      body: Record<string, unknown>,
    ): Promise<ExportResponse> => {
      const enc = body.encryption as
        | { algorithm: string; recipient: string }
        | undefined
      expect(enc).toEqual({
        algorithm: ARCHIVE_ENCRYPTION_ALGORITHM,
        recipient: ring.active.recipient,
      })
      const encrypter = new Encrypter()
      encrypter.addRecipient(enc?.recipient ?? '')
      const ct = Buffer.from(await encrypter.encrypt(plaintext))
      await fetch(String(body.url), { method: 'PUT', body: ct })
      return {
        sizeBytes: ct.length,
        sha256: createHash('sha256').update(ct).digest('hex'),
        format: forceDowngrade ? 'tar.gz' : ENCRYPTED_ARCHIVE_FORMAT,
        entries: 1,
        durationMs: 1,
      }
    }

    const strictTransfers = new Transfers({
      db,
      api: { send: sendMock },
      store: fleetStore,
      ledger: new Ledger({ db, deployment: 'test' }),
      archives,
      provider: 'fleet',
      archiveKeys: ring,
      requireArchiveEncryption: true,
      log: () => undefined,
    })

    // First attempt returns unencrypted `format: 'tar.gz'` despite encryption -> refused as silent downgrade.
    forceDowngrade = true
    expect(await strictTransfers.upload(archiveId)).toBe('failed')
    await db.execute(
      sql`UPDATE fleet_archives SET status = 'local', attempts = 0 WHERE id = ${archiveId}`,
    )

    // Next attempt returns `tar.gz.age` and succeeds, persisting key id + algorithm.
    forceDowngrade = false
    expect(await strictTransfers.upload(archiveId)).toBe('ready')
    const [saved] = await rows<{
      object_key: string
      sha256: string
      encryption_algorithm: string | null
      encryption_key_id: string | null
    }>(
      db,
      sql`SELECT object_key, sha256, encryption_algorithm, encryption_key_id FROM fleet_archives WHERE id = ${archiveId}`,
    )
    expect(saved.object_key).toEndWith(`.${ENCRYPTED_ARCHIVE_FORMAT}`)
    expect(saved.encryption_algorithm).toBe(ARCHIVE_ENCRYPTION_ALGORITHM)
    expect(saved.encryption_key_id).toBe(ring.active.keyId)

    // Missing `encrypted-archives` refuses move export when strict, and refuses restore unwrap.
    await expect(
      strictTransfers.exportForMove(
        {
          id: legacyNode.id,
          api_address: '127.0.0.1:9001',
          features: ['placement-epochs'],
        } as never,
        'move-box',
        2,
        [],
      ),
    ).rejects.toThrow(ENCRYPTED_ARCHIVES_FEATURE)

    const snapHandle = encodeSnapshot({
      deployment: 'test',
      key: workload,
      archive: archiveId,
      epoch: 1,
    })
    await expect(
      archives.source(
        { kind: 'snapshot', snapshot: snapHandle },
        { id: legacyNode.id, features: ['placement-epochs'] },
        'other-box',
      ),
    ).rejects.toThrow(ENCRYPTED_ARCHIVES_FEATURE)

    const restoreSpec = await archives.source(
      { kind: 'snapshot', snapshot: snapHandle },
      { id: node.id, features: [ENCRYPTED_ARCHIVES_FEATURE] },
      'other-box',
    )
    expect('url' in restoreSpec).toBe(true)
    if ('url' in restoreSpec) {
      expect(restoreSpec.decryption?.algorithm).toBe(
        ARCHIVE_ENCRYPTION_ALGORITHM,
      )
      expect(
        Buffer.from(restoreSpec.decryption?.fileKey ?? '', 'base64').length,
      ).toBe(16)
    }

    // Clear local_id so exportSnapshot exercises the S3 copyTo decryption fallback path.
    await db.execute(
      sql`UPDATE fleet_archives SET local_deleted_at = now() WHERE id = ${archiveId}`,
    )
    const exportedTarget = await store.archiveTarget(
      'exported/decrypted.tar.gz',
    )
    const exported = await strictTransfers.exportSnapshot(
      snapHandle,
      exportedTarget,
    )
    expect(exported).toEqual({
      sizeBytes: plaintext.length,
      sha256: plaintextSha,
    })
    expect(store.objects.get('exported/decrypted.tar.gz')).toEqual(plaintext)
  })
})
