// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Interactive terminals and streamed recursive copies use the public SDK. Local symlinks are
 * refused, and remote directory entries must be single names before joining local paths. */
import { lstat } from 'node:fs/promises'
import type { Hermitbox, Process, Sandbox } from 'hermitbox'

import { output } from '../../sdk/typescript/src/agent.ts'

/** The local terminal's size. One that reports 0 (`script` with piped input, a pty nobody
 * sized) has none, and the agent refuses a size of 0, so 80 by 24 stands in. */
function size() {
  return {
    cols: process.stdout.columns || 80,
    rows: process.stdout.rows || 24,
  }
}

export async function terminal(box: Pick<Sandbox | Process, 'terminal'>) {
  const term = await box.terminal(size())
  const raw = process.stdin.isRaw
  const send = (data: Buffer) => term.stdin.write(data)
  const resize = () => {
    const { cols, rows } = size()
    term.resize(cols, rows)
  }
  const restoreMode = () => {
    if (process.stdin.isTTY) process.stdin.setRawMode(raw)
  }
  const hangup = () => {
    try {
      restoreMode()
    } finally {
      // A signal can terminate the client before the stream's finally block runs.
      if (process.listenerCount('SIGHUP') === 0)
        process.kill(process.pid, 'SIGHUP')
    }
  }
  try {
    if (process.stdin.isTTY) {
      process.once('SIGHUP', hangup)
      process.stdin.setRawMode(true)
    }
    process.stdin.on('data', send)
    process.stdout.on('resize', resize)
    process.stdin.resume()
    let status: number | undefined
    for await (const chunk of output(term.events())) {
      if (chunk.type === 'exit') {
        status = chunk.code ?? 1
        continue
      }
      if (chunk.type !== 'stdout' && chunk.type !== 'stderr') continue
      if (!process.stdout.write(chunk.data))
        await new Promise<void>((resolve) =>
          process.stdout.once('drain', resolve),
        )
    }
    // The socket closed with no exit from the shell: the session ended under it.
    if (status === undefined)
      throw new Error('The terminal closed before its shell exited')
    return status
  } finally {
    process.off('SIGHUP', hangup)
    process.stdin.off('data', send)
    process.stdout.off('resize', resize)
    restoreMode()
    process.stdin.pause()
    term.close()
  }
}

export async function copy(
  client: Hermitbox,
  source: string,
  destination: string,
) {
  const remote = /^([^/:]+):(.*)$/
  const from = remote.exec(source),
    to = remote.exec(destination)
  if (Boolean(from) === Boolean(to))
    throw new Error('cp needs one sandbox:path and one local path')
  const match = (from ?? to) as RegExpExecArray
  // A directory goes up as one archive, which the sandbox's agent unpacks, so that alone wakes
  // it; files and downloads use the data directory as it is.
  const directory = !from && (await lstat(source)).isDirectory()
  const box = await client.sandbox(match[1] as string, { wake: directory })
  const path = match[2] || '.'
  if (from)
    await ((await box.files.stat(path)).kind === 'directory'
      ? box.files.downloadDir(path, destination)
      : box.files.download(path, destination))
  else
    await (directory
      ? box.files.uploadDir(source, path)
      : box.files.upload(source, path))
}
