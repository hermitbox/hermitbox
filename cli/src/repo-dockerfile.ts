// SPDX-License-Identifier: AGPL-3.0-only
/** Read runtime declarations from the final Dockerfile stage. Build steps run when the operator builds its image. */
import { posix } from 'node:path'

type Stage = {
  from: string
  custom: boolean
  port?: number
  cmd?: string
  cmdSetHere?: boolean
  shellEntrypoint?: boolean
  entrypoint?: string
  workdir?: string
}
export const shellWord = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

function command(text: string) {
  if (!text.startsWith('[')) return text
  const argv: unknown = JSON.parse(text)
  if (!Array.isArray(argv) || !argv.every((value) => typeof value === 'string'))
    throw new Error('Invalid Dockerfile command array')
  return argv.map(shellWord).join(' ')
}

export function finalStage(docker: string | undefined) {
  if (!docker) return
  const named = new Map<string, Stage>()
  let stage: Stage | undefined
  for (const raw of docker.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const instruction = /^([A-Z]+)\s+(.+)$/i.exec(raw.trim())
    if (!instruction) continue
    const op = instruction[1].toUpperCase()
    const args = instruction[2].trim()
    if (op === 'FROM') {
      const from = /^(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?$/i.exec(args)
      if (!from) throw new Error('Could not read the final Dockerfile base')
      const parent = named.get(from[1].toLowerCase())
      stage = parent
        ? { ...parent, cmdSetHere: false }
        : { from: from[1], custom: false }
      if (from[2]) named.set(from[2].toLowerCase(), stage)
      continue
    }
    if (!stage) continue
    if (op === 'EXPOSE') {
      const tcp = args
        .split(/\s+/)
        .find((item) => /^\d+(?:\/tcp)?$/i.test(item))
      if (tcp) stage.port = Number(tcp.split('/')[0])
    } else if (op === 'CMD') {
      stage.cmd = command(args)
      stage.cmdSetHere = true
    } else if (op === 'ENTRYPOINT') {
      stage.entrypoint = command(args)
      stage.shellEntrypoint = !args.startsWith('[')
      if (!stage.cmdSetHere) stage.cmd = undefined
      stage.custom = true
    } else if (op === 'WORKDIR') {
      stage.workdir = posix.resolve(stage.workdir ?? '/', args)
      stage.custom = true
    } else if (!['LABEL', 'MAINTAINER'].includes(op)) stage.custom = true
  }
  if (!stage) throw new Error('Dockerfile has no FROM stage')
  const start = stage.shellEntrypoint
    ? stage.entrypoint
    : [stage.entrypoint, stage.cmd].filter(Boolean).join(' ') || undefined
  return { ...stage, start }
}
