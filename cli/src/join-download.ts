// SPDX-License-Identifier: AGPL-3.0-only
/** Bounded bootstrap reads: pin CA bytes, then require verified TLS with no redirects or socket reuse. */
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { get, type RequestOptions } from 'node:https'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { FLEET_TLS } from '../../control/src/tls.ts'

function read(
  url: string,
  tls: RequestOptions,
  maximum: number,
  timeoutMs = 30 * SECOND_MS,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        ...FLEET_TLS,
        ...tls,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        if (response.statusCode !== StatusCodes.OK) {
          reject(
            new Error(
              `Bootstrap download refused (HTTP ${response.statusCode})`,
            ),
          )
          response.destroy()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maximum) {
            reject(new Error('Bootstrap response exceeds its byte limit'))
            response.destroy()
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => resolve(Buffer.concat(chunks)))
        response.on('error', () =>
          reject(new Error('Bootstrap response was interrupted')),
        )
      },
    )
    request.on('error', () =>
      reject(new Error('Bootstrap transport verification failed')),
    )
  })
}

function streamToFile(
  url: string,
  tls: RequestOptions,
  destination: string,
  maximum: number,
  timeoutMs = 5 * MINUTE_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const request = get(
      url,
      {
        ...FLEET_TLS,
        ...tls,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        if (response.statusCode !== StatusCodes.OK) {
          fail(
            new Error(
              `Bootstrap download refused (HTTP ${response.statusCode})`,
            ),
          )
          response.destroy()
          return
        }
        const output = createWriteStream(destination, {
          flags: 'wx',
          mode: 0o600,
        })
        let size = 0
        let ended = false
        output.on('error', () => {
          response.destroy()
          fail(new Error('Bootstrap asset staging failed'))
        })
        output.on('finish', () => {
          if (!settled) {
            settled = true
            resolve()
          }
        })
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maximum) {
            response.destroy()
            output.destroy()
            fail(new Error('Bootstrap response exceeds its byte limit'))
            return
          }
          if (!output.write(chunk)) response.pause()
        })
        output.on('drain', () => response.resume())
        response.on('end', () => {
          ended = true
          if (!settled) output.end()
        })
        response.on('close', () => {
          if (!ended) {
            output.destroy()
            fail(new Error('Bootstrap response was interrupted'))
          }
        })
        response.on('error', () => {
          output.destroy()
          fail(new Error('Bootstrap response was interrupted'))
        })
      },
    )
    request.on('error', () =>
      fail(new Error('Bootstrap transport verification failed')),
    )
  })
}

export async function pinnedJoinDownloads(base: string, hash: string) {
  // This one untrusted certificate read carries no secret and is accepted only by its token hash.
  const ca = await read(
    `${base}/fleet/v1/ca.pem`,
    { rejectUnauthorized: false },
    64 * 1024,
  )
  if (createHash('sha256').update(ca).digest('hex') !== hash)
    throw new Error('Join CA pin verification FAILED')
  return {
    ca,
    get: (path: string, maximum: number) =>
      read(
        `${base}/fleet/v1/${path}`,
        { ca, rejectUnauthorized: true },
        maximum,
      ),
    toFile: (
      path: string,
      destination: string,
      maximum: number,
      timeoutMs = 5 * MINUTE_MS,
    ) =>
      streamToFile(
        `${base}/fleet/v1/${path}`,
        { ca, rejectUnauthorized: true },
        destination,
        maximum,
        timeoutMs,
      ),
  }
}
