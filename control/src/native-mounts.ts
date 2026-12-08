// SPDX-License-Identifier: AGPL-3.0-only
/** Mount credentials are sealed in versioned AES-256-GCM envelopes at the control storage owner
 * and delivered only over the scoped agent transport. Neither sandbox specs, operation records nor
 * mount listings contain them. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { sandboxTokenSchema } from './agents.ts'
import type { Db } from './database.ts'
import { SECOND_MS } from './durations.ts'
import { fetchAgent } from './managed-api.ts'
import { agentSchema } from './node-contract.ts'
import { SandboxError } from './sandboxes.ts'
import { type SecretKey, UnreadableSecrets } from './sealed-secrets.ts'
import { one, rows } from './sql.ts'

export const mountSchema = agentSchema('MountSpec')
export type MountSpec =
  import('../../sdk/typescript/src/generated/agent.ts').components['schemas']['MountSpec']

const VERSION = 1
const ALGORITHM = 'A256GCM'
const PURPOSE = 'hermitbox-mounts'
/** AES-256 takes a 32-byte key; GCM a 96-bit nonce and a full 128-bit tag (NIST SP 800-38D). */
const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const DERIVED_KEY_ID = 'mounts'

export interface SealedMounts {
  v: typeof VERSION
  alg: typeof ALGORITHM
  kid: string
  iv: string
  /** Ciphertext then tag, base64url. */
  data: string
}

function deriveMountKey(sealKey: string): Buffer {
  if (sealKey.length < KEY_BYTES)
    throw new SandboxError(
      'unsupported',
      'Mount credential sealing is not configured',
    )
  return createHash('sha256')
    .update(`${PURPOSE}-v${VERSION}\0`)
    .update(sealKey)
    .digest()
}

export class NativeMounts {
  readonly #ring: ReadonlyMap<string, Buffer>
  readonly #sealing: SecretKey | null
  readonly #legacyKey: Buffer | null

  constructor(
    private db: Db,
    keys: string | readonly SecretKey[],
    private readonly agentSocket?: string,
    legacySealKey?: string,
  ) {
    if (typeof keys === 'string') {
      const key = keys.length >= KEY_BYTES ? deriveMountKey(keys) : null
      this.#sealing = key ? { id: DERIVED_KEY_ID, key } : null
      this.#ring = key ? new Map([[DERIVED_KEY_ID, key]]) : new Map()
      const fallback = legacySealKey ?? keys
      this.#legacyKey =
        fallback.length >= KEY_BYTES ? deriveMountKey(fallback) : key
    } else {
      this.#sealing = keys[0] ?? null
      this.#ring = new Map(keys.map((entry) => [entry.id, entry.key]))
      this.#legacyKey =
        legacySealKey && legacySealKey.length >= KEY_BYTES
          ? deriveMountKey(legacySealKey)
          : null
    }
  }
  static #aad(kid: string, id: string, project: string) {
    return Buffer.from(
      JSON.stringify([PURPOSE, VERSION, ALGORITHM, kid, id, project]),
    )
  }
  seal(id: string, project: string, specs: MountSpec[]) {
    if (!this.#sealing)
      throw new SandboxError(
        'unsupported',
        'Mount credential sealing is not configured',
      )
    const { id: kid, key } = this.#sealing,
      iv = randomBytes(NONCE_BYTES),
      cipher = createCipheriv('aes-256-gcm', key, iv, {
        authTagLength: TAG_BYTES,
      })
    cipher.setAAD(NativeMounts.#aad(kid, id, project))
    const data = Buffer.concat([
      cipher.update(JSON.stringify(specs)),
      cipher.final(),
      cipher.getAuthTag(),
    ])
    const envelope: SealedMounts = {
      v: VERSION,
      alg: ALGORITHM,
      kid,
      iv: iv.toString('base64url'),
      data: data.toString('base64url'),
    }
    return JSON.stringify(envelope)
  }
  open(id: string, project: string, sealed: string): MountSpec[] {
    if (sealed.trimStart().startsWith('{')) {
      let envelope: Partial<SealedMounts>
      try {
        envelope = JSON.parse(sealed) as Partial<SealedMounts>
      } catch {
        throw new UnreadableSecrets('Sealed mount credentials are malformed')
      }
      const key =
        typeof envelope.kid === 'string'
          ? this.#ring.get(envelope.kid)
          : undefined
      if (
        envelope.v !== VERSION ||
        envelope.alg !== ALGORITHM ||
        !key ||
        typeof envelope.kid !== 'string' ||
        typeof envelope.iv !== 'string' ||
        typeof envelope.data !== 'string'
      )
        throw new UnreadableSecrets(
          'Sealed mount credentials use an unknown format, algorithm or key',
        )
      try {
        const raw = Buffer.from(envelope.data, 'base64url')
        if (raw.length < TAG_BYTES)
          throw new UnreadableSecrets('Truncated mount credential ciphertext')
        const decipher = createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(envelope.iv, 'base64url'),
          { authTagLength: TAG_BYTES },
        )
        decipher.setAAD(NativeMounts.#aad(envelope.kid, id, project))
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES))
        return JSON.parse(
          Buffer.concat([
            decipher.update(raw.subarray(0, raw.length - TAG_BYTES)),
            decipher.final(),
          ]).toString(),
        ) as MountSpec[]
      } catch (error) {
        if (error instanceof UnreadableSecrets) throw error
        throw new UnreadableSecrets(
          'Sealed mount credentials do not open for this record',
        )
      }
    }
    if (!this.#legacyKey)
      throw new SandboxError(
        'unsupported',
        'Mount credential sealing is not configured',
      )
    const data = Buffer.from(sealed, 'base64')
    if (data.length < NONCE_BYTES + TAG_BYTES)
      throw new UnreadableSecrets('Truncated mount credential ciphertext')
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.#legacyKey,
      data.subarray(0, NONCE_BYTES),
      { authTagLength: TAG_BYTES },
    )
    decipher.setAAD(Buffer.from(JSON.stringify([id, project])))
    decipher.setAuthTag(data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
    return JSON.parse(
      Buffer.concat([
        decipher.update(data.subarray(NONCE_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString(),
    ) as MountSpec[]
  }
  async save(id: string, project: string, specs: MountSpec[]) {
    const sealed = this.seal(id, project, specs)
    await this.db.execute(
      sql`INSERT INTO sandbox_mounts(sandbox,project,sealed) VALUES(${id},${project},${sealed}) ON CONFLICT(sandbox) DO UPDATE SET sealed=excluded.sealed WHERE sandbox_mounts.project=excluded.project`,
    )
  }
  async remove(id: string) {
    await this.db.execute(sql`DELETE FROM sandbox_mounts WHERE sandbox=${id}`)
  }
  async initialize(
    id: string,
    project: string,
    credential: z.infer<typeof sandboxTokenSchema>,
  ) {
    const row = await one<{ sealed: string }>(
      this.db,
      sql`SELECT sealed FROM sandbox_mounts WHERE sandbox=${id} AND project=${project}`,
    )
    if (!row) return
    const mounts = this.open(id, project, row.sealed)
    const response = await fetchAgent(
      credential.url,
      '/_hermitbox/mounts',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mounts }),
        redirect: 'manual',
        signal: AbortSignal.timeout(45 * SECOND_MS),
      },
      this.agentSocket,
    )
    await response.body?.cancel()
    if (!response.ok)
      throw new SandboxError(
        'mount_failed',
        'The container tier refused an initial FUSE mount; check the endpoint and host native-tools policy',
      )
  }
  async maintain(run: (id: string, project: string) => Promise<unknown>) {
    const pending = await rows<{ id: string; project: string }>(
      this.db,
      sql`SELECT b.id,b.project FROM sandboxes b JOIN sandbox_mounts m ON m.sandbox=b.id WHERE b.deleted_at IS NULL AND b.state='running'`,
    )
    await Promise.all(
      Array.from({ length: Math.min(4, pending.length) }, async () => {
        while (pending.length) {
          const box = pending.shift()
          if (!box) break
          try {
            await run(box.id, box.project)
          } catch (error) {
            console.error(
              'Mount bootstrap failed',
              box.id,
              error instanceof SandboxError ? error.code : 'unavailable',
            )
          }
        }
      }),
    )
  }
}
