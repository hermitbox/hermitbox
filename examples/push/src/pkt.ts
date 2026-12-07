// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The few frames of Git's smart HTTP this example reads and writes around a
 * push it hands to Artifacts: the pkt-line framing, the ref updates at the
 * head of a receive-pack request, the side-band channels of its answer, and
 * the report-status lines inside them. Artifacts is the Git server; this only
 * reads what it needs to know which commit arrived, and adds `remote:` lines.
 *
 * It is not for packfiles or objects, which never pass through it.
 * The formats are Git's: gitprotocol-common(5), gitprotocol-pack(5) and
 * gitprotocol-http(5).
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** The pkt-line that ends a section (gitprotocol-common(5)). */
export const FLUSH = encoder.encode('0000')
/** The four hexadecimal digits of a pkt-line's length, which counts itself. */
const HEADER = 4
/** The largest pkt-line, header included (gitprotocol-common(5)). */
const MAX_PKT = 65520
/** The side-band channels (gitprotocol-pack(5)): pack or report data,
 * progress shown as `remote:`, and a fatal error. */
export const BAND = { data: 1, progress: 2, error: 3 } as const
/** The object ID of nothing: a ref being made or deleted. */
export const ZERO_ID = /^0+$/

/** One pkt-line holding `payload`. */
export function pkt(payload: string | Uint8Array) {
  const bytes = typeof payload === 'string' ? encoder.encode(payload) : payload
  if (bytes.length + HEADER > MAX_PKT)
    throw new RangeError('A pkt-line holds at most 65516 bytes')
  const out = new Uint8Array(bytes.length + HEADER)
  out.set(
    encoder.encode((bytes.length + HEADER).toString(16).padStart(HEADER, '0')),
  )
  out.set(bytes, HEADER)
  return out
}

/** One pkt-line on side-band channel `band`. */
export function band(channel: number, payload: string | Uint8Array) {
  const bytes = typeof payload === 'string' ? encoder.encode(payload) : payload
  const out = new Uint8Array(bytes.length + 1)
  out[0] = channel
  out.set(bytes, 1)
  return pkt(out)
}

/** A line Git prints as `remote: <line>`. */
export const progress = (line: string) => band(BAND.progress, `${line}\n`)

export type Line = { flush: true } | { flush: false; payload: Uint8Array }

/** The pkt-lines at the start of `bytes`, up to `stop` flushes, and where
 * they end. A malformed length ends the read. */
export function readLines(bytes: Uint8Array, stop = Infinity) {
  const lines: Line[] = []
  let at = 0
  let flushes = 0
  while (at + HEADER <= bytes.length && flushes < stop) {
    const length = Number.parseInt(
      decoder.decode(bytes.subarray(at, at + HEADER)),
      16,
    )
    if (!Number.isInteger(length) || (length > 0 && length < HEADER)) break
    if (length === 0) {
      lines.push({ flush: true })
      flushes++
      at += HEADER
      continue
    }
    if (at + length > bytes.length) break
    lines.push({
      flush: false,
      payload: bytes.subarray(at + HEADER, at + length),
    })
    at += length
  }
  return { lines, end: at }
}

export type Update = { old: string; new: string; ref: string }

/** The ref updates and capabilities at the head of a receive-pack request
 * (gitprotocol-pack(5), "Reference Update Request"). */
export function readUpdates(body: Uint8Array) {
  const { lines } = readLines(body, 1)
  const updates: Update[] = []
  let capabilities = new Set<string>()
  for (const line of lines) {
    if (line.flush) break
    let text = decoder.decode(line.payload).replace(/\n$/, '')
    const nul = text.indexOf('\0')
    if (nul >= 0) {
      capabilities = new Set(
        text
          .slice(nul + 1)
          .trim()
          .split(' '),
      )
      text = text.slice(0, nul)
    }
    const [old, next, ref] = text.split(' ')
    if (old && next && ref) updates.push({ old, new: next, ref })
  }
  return { updates, capabilities }
}

/** The branch a push made or moved, if any: the first update to a branch
 * that doesn't delete it. */
export function pushedBranch(updates: Update[]) {
  return updates.find(
    (update) =>
      update.ref.startsWith('refs/heads/') && !ZERO_ID.test(update.new),
  )
}

/** Splits a side-band answer into its pkt-lines, keeping each whole, and
 * reads the report-status inside channel 1: whether the pack unpacked and
 * which refs were refused, with Git's reason. */
export function readAnswer(bytes: Uint8Array) {
  const { lines } = readLines(bytes)
  const data: number[] = []
  const frames: Uint8Array[] = []
  for (const line of lines) {
    if (line.flush) continue
    frames.push(pkt(line.payload))
    if (line.payload[0] === BAND.data) data.push(...line.payload.subarray(1))
  }
  const report = readLines(new Uint8Array(data)).lines.flatMap((line) =>
    line.flush ? [] : [decoder.decode(line.payload).replace(/\n$/, '')],
  )
  const unpacked = report.includes('unpack ok')
  const refused = report.filter((line) => line.startsWith('ng '))
  return { frames, unpacked, refused, report }
}

/** A report-status of our own for a push this example refuses before it
 * reaches Artifacts, on channel 1 when the client asked for side bands: the
 * reason shows beside the ref. */
export function refusal(updates: Update[], reason: string, sideband: boolean) {
  const report = concat([
    pkt('unpack ok\n'),
    ...updates.map((update) => pkt(`ng ${update.ref} ${reason}\n`)),
    FLUSH,
  ])
  return sideband ? band(BAND.data, report) : report
}

export function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
