// SPDX-License-Identifier: Apache-2.0
/**
 * `hermitbox serve PORT COMMAND`, the Worker's side, through Hermitbox's TypeScript SDK: the
 * command is saved in the computer's data directory, so its entrypoint starts it again on every
 * boot; it is started with `box.spawn`, and `process.expose(port)` waits until it answers and gives
 * the port a URL anyone can open. A request to that URL while the computer sleeps wakes it, and the
 * saved command starts with it. `hermitbox serve PORT` alone gives the port a URL at once
 * (`box.expose`) for something the visitor runs themselves, and saves nothing.
 *
 * Not for which ports a visitor has (`computer.ts` keeps them) or the shell side (`inside.ts`).
 */

import { Hermitbox, HermitboxError, type Sandbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { HermitboxFailure } from './hermitbox.ts'
import {
  forgetCommand,
  LOGS,
  logTail,
  SERVES,
  serveFile,
  startCommand,
} from './inside.ts'

/** The lowest port an ordinary user may listen on (`ip_unprivileged_port_start`'s default) and
 * the highest a port can be (TCP's 16 bits). */
export const LOWEST_PORT = 1024
export const HIGHEST_PORT = 65535
export const MAX_COMMAND_CHARS = 2000
const MAX_CWD_CHARS = 1024
/** How long a started server has to answer before the serve fails. */
const ANSWER_TIMEOUT = '45s'

export type ServeRequest = { port: number; command: string; cwd: string }

export type Served = {
  port: number
  url: string
  /** The saved command, or `null` for a port served at once with nothing saved. */
  command: string | null
}

function refuse(code: string, message: string): never {
  throw new HermitboxFailure(StatusCodes.BAD_REQUEST, code, message)
}

/** Reads a port the visitor named, or refuses it in words they can act on. */
export function readPort(value: unknown): number {
  const port = Number(value)
  if (!Number.isInteger(port) || port < LOWEST_PORT || port > HIGHEST_PORT)
    refuse(
      'port',
      `A port is a number from ${LOWEST_PORT} to ${HIGHEST_PORT}, such as 8000`,
    )
  return port
}

/** Reads a serve request from the page: a port, the command (empty for a port served at once)
 * and the folder the visitor typed it in. */
export function readServe(body: Record<string, unknown>): ServeRequest {
  const port = readPort(body.port)
  const command = typeof body.command === 'string' ? body.command.trim() : ''
  if (command.length > MAX_COMMAND_CHARS || command.includes('\0'))
    refuse('command', `A command is at most ${MAX_COMMAND_CHARS} characters`)
  const cwd = typeof body.cwd === 'string' ? body.cwd : ''
  if (!cwd.startsWith('/') || cwd.length > MAX_CWD_CHARS || cwd.includes('\0'))
    refuse('cwd', 'The folder the command was typed in is not readable')
  return { port, command, cwd }
}

/** The SDK's handle on a computer that is awake. */
export function handle(url: string, key: string, id: string) {
  return new Hermitbox({ url, key }).sandbox(id, { wake: false })
}

/** The SDK's refusal, as the demo's own, so the Worker answers both the same way. */
function asFailure(error: unknown): unknown {
  if (error instanceof HermitboxError)
    return new HermitboxFailure(
      error.status || StatusCodes.BAD_GATEWAY,
      error.code,
      error.message,
      error.details,
    )
  return error
}

/** Saves and starts the command, then exposes its port once it answers. A command that exits
 * first, or never answers, is forgotten, and the failure carries the last lines it printed. */
export async function serve(
  box: Sandbox,
  request: ServeRequest,
): Promise<Served & { ms: number }> {
  const started = Date.now()
  const { port, command, cwd } = request
  try {
    if (!command)
      return {
        port,
        url: await box.expose(port),
        command: null,
        ms: Date.now() - started,
      }
    // The data directory's paths are relative to it.
    const relative = (path: string) => path.replace(/^\/data\//, '')
    await box.write(`${relative(SERVES)}/${port}`, serveFile(cwd, command))
    await box.write(`${relative(LOGS)}/${port}.log`, '')
    const process = await box.spawn(startCommand(port))
    try {
      const url = await process.expose(port, { timeout: ANSWER_TIMEOUT })
      return { port, url, command, ms: Date.now() - started }
    } catch (error) {
      const printed = await box
        .run(logTail(port))
        .then((result) => result.stdout.trim())
        .catch(() => '')
      await box.run(forgetCommand(port)).catch(() => undefined)
      const failure = asFailure(error)
      if (failure instanceof HermitboxFailure && printed)
        throw new HermitboxFailure(
          failure.status,
          failure.code,
          failure.message,
          { printed },
        )
      throw failure
    }
  } catch (error) {
    throw asFailure(error)
  }
}

/** Stops a port's server, forgets its command and takes its URL away. */
export async function unserve(box: Sandbox, port: number) {
  const started = Date.now()
  try {
    const stopped = await box.run(forgetCommand(port))
    if (stopped.code !== 0)
      throw new HermitboxFailure(
        StatusCodes.CONFLICT,
        'not_stopped',
        `The server on port ${port} did not stop; try hermitbox stop ${port} again`,
      )
    await box.unexpose(port).catch((error: unknown) => {
      if (
        !(error instanceof HermitboxError) ||
        error.status !== StatusCodes.NOT_FOUND
      )
        throw error
    })
  } catch (error) {
    throw asFailure(error)
  }
  return { port, ms: Date.now() - started }
}
