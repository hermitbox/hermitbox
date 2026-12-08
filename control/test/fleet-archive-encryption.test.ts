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
import { Admission } from '../src/admission.ts'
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
import { encodeHandle, encodeSnapshot } from '../src/handle.ts'
import { THRESHOLDS } from '../src/health.ts'
import { Ledger } from '../src/ledger.ts'
import { NodeChoice } from '../src/node-choice.ts'
import { DEFAULTS } from '../src/placement.ts'
import { heartbeat } from '../src/registry.ts'
import { Rehoming } from '../src/rehoming.ts'
import type { ProgressSink, RuntimeSpec } from '../src/runtime-model.ts'
import { rows } from '../src/sql.ts'
import { Transfers } from '../src/transfers.ts'
import type {
  EnsureResponse,
  ExportResponse,
  WorkloadView,
} from '../src/wire.ts'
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
    allocatableMemoryMb = 4096,
    region = 'eu',
  ): Promise<EnrolledNode> {
    const node = await enrollNode(db, ca, name, { region })
    await heartbeat(
      db,
      registryOptions(),
      node.id,
      node.sha,
      beat(node, 's', ++seq, [], {
        features,
        capacity: capacity({ allocatableMemoryMb }),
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

  test('relocate and rebuild filter mixed-fleet destinations by encrypted-archives capability', async () => {
    const baseFeatures = [
      'placement-epochs',
      'data-transfer',
      'local-snapshots',
      'export-exclude',
      'tier-process',
      'default-tier-process',
    ]
    const region = 'us'
    const srcNode = await addNode(
      'enc-src',
      [...baseFeatures, ENCRYPTED_ARCHIVES_FEATURE],
      4096,
      region,
    )
    const legacyPeer = await addNode(
      'legacy-big-peer',
      baseFeatures,
      8192,
      region,
    )

    const workload = 'box-rehome'
    const handle = encodeHandle({
      deployment: 'test',
      key: workload,
      node: srcNode.id,
      nodeName: 'enc-src',
      epoch: 1,
      region,
      edgeHost: null,
      controlHost: null,
      ports: {},
    })
    await db.execute(sql`
      INSERT INTO fleet_placements (workload, node_id, epoch, state, region_key, memory_mb, cpu_millis, disk_gb, desired_power, power_changed_at, move_requested_at)
      VALUES (${workload}, ${srcNode.id}, 1, 'placed', ${region}, 512, 250, 1, 'running', now(), now())`)
    await db.execute(sql`
      INSERT INTO fleet_placement_history (workload, epoch, node_id, reason)
      VALUES (${workload}, 1, ${srcNode.id}, 'placed')`)

    const stopCalls: string[] = []
    const restoreCalls: Array<{
      nodeId: string
      source: Record<string, unknown>
    }> = []
    const ledger = new Ledger({ db, deployment: 'test' })
    const choice = new NodeChoice({
      cpuMillisPerGb: 250,
      thresholds: THRESHOLDS,
      placement: DEFAULTS,
    })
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
    const transfers = new Transfers({
      db,
      api: {
        send: async (_n, _path, body) => {
          const enc = body.encryption as
            | { algorithm: string; recipient: string }
            | undefined
          expect(enc?.algorithm).toBe(ARCHIVE_ENCRYPTION_ALGORITHM)
          const encrypter = new Encrypter()
          encrypter.addRecipient(enc?.recipient ?? '')
          const ct = Buffer.from(
            await encrypter.encrypt(Buffer.from('moved-encrypted-payload')),
          )
          await fetch(String(body.url), { method: 'PUT', body: ct })
          return {
            sizeBytes: ct.length,
            sha256: createHash('sha256').update(ct).digest('hex'),
            format: ENCRYPTED_ARCHIVE_FORMAT,
            entries: 1,
            durationMs: 1,
          }
        },
      },
      store: fleetStore,
      ledger,
      archives,
      provider: 'fleet',
      archiveKeys: ring,
      requireArchiveEncryption: true,
      log: () => undefined,
    })
    const fakeView = (
      key: string,
      epoch: number,
      state: 'running' | 'stopped',
    ) =>
      ({
        id: key,
        epoch,
        generation: 1,
        specDigest: 'test-spec-digest',
        supersededBy: null,
        state,
        changedAt: new Date().toISOString(),
        ports: [],
      }) as unknown as WorkloadView
    const mockApi = {
      view: async (_node: { id: string }, key: string) =>
        fakeView(key, 1, 'running'),
      put: async (
        _node: { id: string },
        key: string,
        _spec: RuntimeSpec,
        epoch: number,
      ) =>
        ({
          outcome: 'created',
          restarted: false,
          workload: fakeView(key, epoch, 'stopped'),
        }) as unknown as EnsureResponse,
      power: async (
        node: { id: string },
        key: string,
        epoch: number,
        action: string,
      ) => {
        if (action === 'stop') stopCalls.push(node.id)
        return {
          changed: true,
          forced: false,
          workload: fakeView(
            key,
            epoch,
            action === 'stop' ? 'stopped' : 'running',
          ) as unknown as EnsureResponse['workload'],
        }
      },
      restore: async (
        node: { id: string },
        _key: string,
        _epoch: number,
        source: Record<string, unknown>,
      ) => {
        restoreCalls.push({ nodeId: node.id, source })
        return {
          sizeBytes: 1,
          entries: 1,
          durationMs: 1,
          previousData: null,
          sha256: null,
          skipped: 0,
          unpackedBytes: 1,
        }
      },
      fence: async (_node: { id: string }, key: string, epoch: number) => ({
        changed: true,
        stopped: true,
        workload: fakeView(
          key,
          epoch,
          'stopped',
        ) as unknown as EnsureResponse['workload'],
      }),
      deleteWithData: async () => ({
        data: 'absent' as const,
        existed: false,
        removedContainer: false,
        trashPath: null,
      }),
    }
    const admission = new Admission({
      db,
      api: mockApi,
      choice,
      ledger,
      provider: 'fleet',
    })
    const rehoming = new Rehoming({
      db,
      api: mockApi,
      ledger,
      choice,
      admission,
      archives,
      transfers,
      provider: 'fleet',
      log: () => undefined,
    })
    const spec: RuntimeSpec = {
      image: '',
      isolation: 'process',
      env: {},
      secrets: {},
      resources: { memoryMb: 512, cpuReservationMillis: 250 },
      storage: { mountPath: '/data', sizeGb: 1 },
      ports: [],
      stop: { signal: 'SIGTERM', timeoutSeconds: 5 },
      labels: {},
    }
    const noopProgress: ProgressSink = {
      step: async () => undefined,
      handle: async () => undefined,
    }

    // With only a legacy peer missing encrypted-archives, relocate refuses before stopping source.
    await expect(
      rehoming.relocate(handle, region, spec, noopProgress),
    ).rejects.toThrow(ENCRYPTED_ARCHIVES_FEATURE)
    expect(stopCalls).toEqual([])
    const [untouched] = await rows<{
      node_id: string
      state: string
      epoch: string
    }>(
      db,
      sql`SELECT node_id, state, epoch FROM fleet_placements WHERE workload = ${workload}`,
    )
    expect(untouched).toEqual({
      node_id: srcNode.id,
      state: 'placed',
      epoch: '1',
    })

    // Adding a smaller encryption-capable peer lets relocate skip the larger legacy node cleanly.
    const capPeer = await addNode(
      'enc-small-peer',
      [...baseFeatures, ENCRYPTED_ARCHIVES_FEATURE],
      2048,
      region,
    )
    expect(capPeer.id).not.toBe(legacyPeer.id)
    const movedHandle = await rehoming.relocate(
      handle,
      region,
      spec,
      noopProgress,
    )
    expect(stopCalls).toEqual([srcNode.id])
    expect(restoreCalls.length).toBe(1)
    expect(restoreCalls[0]?.nodeId).toBe(capPeer.id)
    const movedDecryption = restoreCalls[0]?.source.decryption as
      | { algorithm: string; fileKey: string }
      | undefined
    expect(movedDecryption?.algorithm).toBe(ARCHIVE_ENCRYPTION_ALGORITHM)
    expect(Buffer.from(movedDecryption?.fileKey ?? '', 'base64').length).toBe(
      16,
    )

    // Displaced rebuild from an encrypted snapshot also skips legacyPeer and lands on srcNode.
    const snapId = randomUUID()
    const snapKey = fleetStore.objectKey(workload, snapId, true)
    const encrypter = new Encrypter()
    encrypter.addRecipient(ring.active.recipient)
    const snapCt = Buffer.from(
      await encrypter.encrypt(Buffer.from('rebuild-encrypted-snapshot')),
    )
    store.objects.set(snapKey, snapCt)
    const snapSha = createHash('sha256').update(snapCt).digest('hex')
    await db.execute(sql`
      INSERT INTO fleet_archives (id, workload, purpose, epoch, node_id, object_key, sha256, size_bytes, status, consistency, encryption_algorithm, encryption_key_id, captured_at, uploaded_at)
      VALUES (${snapId}, ${workload}, 'snapshot', 2, ${capPeer.id}, ${snapKey}, ${snapSha}, ${snapCt.length}, 'ready', 'stopped', ${ARCHIVE_ENCRYPTION_ALGORITHM}, ${ring.active.keyId}, now(), now())`)
    await db.execute(
      sql`UPDATE fleet_placements SET state = 'displaced' WHERE workload = ${workload}`,
    )

    const snapHandle = encodeSnapshot({
      deployment: 'test',
      key: workload,
      archive: snapId,
      epoch: 2,
    })
    await rehoming.relocate(movedHandle, region, spec, noopProgress, snapHandle)
    expect(restoreCalls.length).toBe(2)
    expect(restoreCalls[1]?.nodeId).toBe(srcNode.id)
    const rebuildDecryption = restoreCalls[1]?.source.decryption as
      | { algorithm: string; fileKey: string }
      | undefined
    expect(rebuildDecryption?.algorithm).toBe(ARCHIVE_ENCRYPTION_ALGORITHM)
    expect(Buffer.from(rebuildDecryption?.fileKey ?? '', 'base64').length).toBe(
      16,
    )

    // With archive encryption required, moving a running workload off a legacy source refuses BEFORE stopping it.
    const legacyWorkload = 'box-legacy-src'
    const legacyHandle = encodeHandle({
      deployment: 'test',
      key: legacyWorkload,
      node: legacyPeer.id,
      nodeName: 'legacy-big-peer',
      epoch: 1,
      region,
      edgeHost: null,
      controlHost: null,
      ports: {},
    })
    await db.execute(sql`
      INSERT INTO fleet_placements (workload, node_id, epoch, state, region_key, memory_mb, cpu_millis, disk_gb, desired_power, power_changed_at, move_requested_at)
      VALUES (${legacyWorkload}, ${legacyPeer.id}, 1, 'placed', ${region}, 512, 250, 1, 'running', now(), now())`)
    await db.execute(sql`
      INSERT INTO fleet_placement_history (workload, epoch, node_id, reason)
      VALUES (${legacyWorkload}, 1, ${legacyPeer.id}, 'placed')`)
    await expect(
      rehoming.relocate(legacyHandle, region, spec, noopProgress),
    ).rejects.toThrow(ENCRYPTED_ARCHIVES_FEATURE)
    expect(stopCalls).toEqual([srcNode.id])
    const [legacyUntouched] = await rows<{
      node_id: string
      state: string
      epoch: string
    }>(
      db,
      sql`SELECT node_id, state, epoch FROM fleet_placements WHERE workload = ${legacyWorkload}`,
    )
    expect(legacyUntouched).toEqual({
      node_id: legacyPeer.id,
      state: 'placed',
      epoch: '1',
    })

    // Restoring an encrypted stored snapshot in place onto a placed legacy node refuses BEFORE stopping or raising epoch.
    await expect(
      rehoming.restore(
        legacyHandle,
        { kind: 'snapshot', snapshot: snapHandle },
        spec,
        noopProgress,
      ),
    ).rejects.toThrow(ENCRYPTED_ARCHIVES_FEATURE)
    expect(stopCalls).toEqual([srcNode.id])
    const [legacyAfterRestoreAttempt] = await rows<{
      node_id: string
      state: string
      epoch: string
    }>(
      db,
      sql`SELECT node_id, state, epoch FROM fleet_placements WHERE workload = ${legacyWorkload}`,
    )
    expect(legacyAfterRestoreAttempt).toEqual({
      node_id: legacyPeer.id,
      state: 'placed',
      epoch: '1',
    })
  })
})
