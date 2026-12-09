// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The agent's tools, on its sandbox. Reading, writing and listing files are
 * the SDK's own AI tools (`hermitboxTools` from `hermitbox/ai`). Two more are
 * this demo's, because the agent's computer is its own and has no internet:
 *
 * - `sandbox_shell` runs any shell command in `/data`, bounded in time and in
 *   the size of one file it may write. (The SDK's `sandbox_run` runs only the
 *   commands an application approved, which suits an app's project, not an
 *   agent's own machine.)
 * - `sandbox_serve` starts a server, writes it down so the sandbox's
 *   entrypoint starts it again on every wake, and gives its port a URL with
 *   `process.expose(port)` once it answers.
 *
 * Every tool's answer is cut to `limits.outputChars` for the model and the
 * page, and every call and answer is reported (`Watch`).
 *
 * Not for the sandbox's lifecycle (computer.ts) or the model (session.ts).
 */
import { type ToolSet, tool } from 'ai'
import { HermitboxError, type Sandbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai'
import { z } from 'zod'
import { COUNTED, DATA, LOGS, RUN, SERVICES } from './computer.ts'
import { limits } from './limits.ts'

/** What the session hears of each tool call. */
export type Watch = {
  called(id: string, name: string, input: unknown): void
  returned(id: string, name: string, output: unknown, failed: boolean): void
  served(port: number, url: string): void
}

/** The SDK's file tools the agent gets. */
const FILE_TOOLS = [
  'sandbox_read',
  'sandbox_write',
  'sandbox_list_files',
] as const

/** Ports a server may take: unprivileged ones, since the sandbox runs as an
 * ordinary user. */
const FIRST_PORT = 1024
const LAST_PORT = 65535

/** Cuts every string in `value` to `limits.outputChars`, saying where. */
export function clip(value: unknown): unknown {
  if (typeof value === 'string')
    return value.length > limits.outputChars
      ? `${value.slice(0, limits.outputChars)}\n… (${value.length - limits.outputChars} more characters cut)`
      : value
  if (Array.isArray(value)) return value.map(clip)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, clip(item)]),
    )
  return value
}

/** A shell word for `text`, single-quoted. */
export function quoted(text: string) {
  return `'${text.replaceAll("'", "'\\''")}'`
}

/** The KiB the agent's files may take, which the guards below hold. */
const LIMIT_KIB = limits.dataBytes / 1024

/** What a guard says when it stops a command or a server. */
const STOPPED = `Stopped: the computer's files passed ${limits.dataBytes / 1024 / 1024} MB, or could not be counted.`

/** Shell lines that watch the agent's files every `seconds` while the
 * process group `target` runs, and kill the group when they pass `limitKib`
 * or can't be counted, saying so on standard error first. With `alive`, a
 * process id, they also kill the group and end once that process is gone or
 * a zombie.
 * The session counts the files again after every answer and ends the agent
 * past the limit; this stops a command or a server while it is still
 * writing. */
function guard(
  target: string,
  seconds: number,
  limitKib: number,
  alive?: string,
) {
  return [
    COUNTED,
    `while sleep ${seconds} >/dev/null 2>&1; do`,
    ...(alive
      ? [
          // Gone, or killed and not yet reaped: Hermitbox reaps a command's
          // process only once its pipes close.
          `  if ! kill -0 ${alive} 2>/dev/null ||`,
          `    [ "$(cut -d ' ' -f 3 /proc/${alive}/stat 2>/dev/null)" = Z ]; then`,
          `    kill -KILL "-${target}" 2>/dev/null`,
          '    exit',
          '  fi',
        ]
      : []),
    '  used=$(counted) || used=-1',
    `  if [ "$used" -lt 0 ] || [ "$used" -gt ${limitKib} ]; then`,
    `    echo ${quoted(STOPPED)} >&2`,
    `    kill -KILL "-${target}" 2>/dev/null`,
    '    exit',
    '  fi',
    'done',
  ]
}

/** The watcher a shell command runs beside it, as `sh -c watcher guard
 * <command's shell> <file of the group's id> <file for its own id>`. */
function shellWatcher(limitKib: number) {
  return ['echo $$ > "$3"', ...guard('$(cat "$2")', 1, limitKib, '"$1"')].join(
    '\n',
  )
}

/** The command `sandbox_shell` runs: in `/data`, with a ceiling on the size
 * of any one file it writes, in a process group of its own that a watcher
 * kills if the agent's files pass their limit (`limitKib`, for tests). The
 * watcher runs in a session of its own and holds none of the command's
 * pipes, so when Hermitbox kills the shell's group at the command's deadline
 * the watcher outlives it and kills the command's group too. */
export function shellCommand(command: string, limitKib = LIMIT_KIB) {
  const blocks = Math.floor(limits.fileBytes / 1024)
  const script = [
    `ulimit -f ${blocks}`,
    `cd ${DATA} || exit`,
    // `setsid` forks when its caller leads a process group, so each group's
    // id is the one its shell writes down, not `$!`.
    'group=$(mktemp) watcher=$(mktemp) said=$(mktemp)',
    `setsid -w sh -c 'echo $$ > "$0"; exec sh -c "$1"' "$group" "$1" & pid=$!`,
    'setsid sh -c "$2" guard "$$" "$group" "$watcher" </dev/null >/dev/null 2>"$said" &',
    'wait "$pid"; code=$?',
    'kill "$(cat "$watcher")" 2>/dev/null',
    'cat "$said" >&2',
    'rm -f "$group" "$watcher" "$said"',
    'exit "$code"',
  ].join('\n')
  return ['sh', '-c', script, 'shell', command, shellWatcher(limitKib)]
}

/** The script that runs a server on `port`: it stops the server an earlier
 * script left on the port (its whole process group), starts this one in a
 * group of its own and notes the group's id, and sends the output to a log
 * the agent can read. `setsid -w` stays until the server ends, so the
 * process `sandbox_serve` watches is the server's. The entrypoint runs every
 * such script on a wake. */
export function serviceScript(
  command: string,
  port: number,
  limitKib = LIMIT_KIB,
) {
  const pid = `${RUN}/${port}.pid`
  const log = `${LOGS}/${port}.log`
  return [
    `old=$(cat ${pid} 2>/dev/null) && kill -TERM "-$old" 2>/dev/null`,
    `ulimit -f ${Math.floor(limits.fileBytes / 1024)}`,
    `cd ${DATA}`,
    // The guard reads the group's id when it acts, so it stops whichever
    // server holds the port then.
    '(',
    ...guard(`$(cat ${pid} 2>/dev/null)`, 2, limitKib),
    `) >/dev/null 2>>${log} &`,
    `exec setsid -w sh -c 'echo $$ > ${pid}; exec sh -c "$1"' service ${quoted(command)} >> ${log} 2>&1`,
  ].join('\n')
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/** Starts `command` as the sandbox's server on `port` and returns its URL. */
/** A Python script, run in the sandbox, that prints the path of the first
 * page a server on port `argv[1]` serves: nothing when its root is a page,
 * else the first folder (two deep) or HTML file its directory listings name,
 * leaving out hidden ones. A static file server's root is a listing of the
 * folder it serves, so the page is where the agent wrote it. */
export const FIND_PAGE = `
import re, sys, urllib.request
base = 'http://127.0.0.1:%s/' % sys.argv[1]
def get(path):
    try:
        return urllib.request.urlopen(base + path, timeout=5).read(65536).decode('utf-8', 'replace')
    except Exception:
        return None
paths = ['']
for depth in range(3):
    deeper = []
    for path in paths:
        body = get(path)
        if body is None:
            continue
        if 'Directory listing for' not in body:
            print(path)
            sys.exit()
        for href in re.findall(r'href="([^"?#]+)"', body):
            if href.startswith(('.', '/')) or '://' in href:
                continue
            if href.endswith('/'):
                deeper.append(path + href)
            elif href.endswith(('.html', '.htm')):
                print(path + href)
                sys.exit()
    paths = deeper
`

async function serve(box: Sandbox, command: string, port: number) {
  const script = `${SERVICES}/${port}.sh`
  await box.write(script.slice(DATA.length + 1), serviceScript(command, port))
  const server = await box.spawn(['sh', script])
  try {
    const root = await server.expose(port, { timeout: limits.serveS })
    const found = await box.run(['python3', '-c', FIND_PAGE, String(port)], {
      timeout: limits.commandS,
    })
    const page = found.code === 0 ? found.stdout.trim() : ''
    const url = page ? `${root}/${page}` : root
    return {
      url,
      port,
      note: `Give the user this URL. ${page ? `The server's root lists files; the page is ${page}. ` : ''}It starts again whenever the computer wakes.`,
    }
  } catch (error) {
    // A server that never answered isn't started again on the next wake.
    await box.run(['rm', '-f', script])
    const log = await box.run(['tail', '-c', '2000', `${LOGS}/${port}.log`])
    const why =
      error instanceof HermitboxError && error.code === 'process_exited'
        ? 'The server exited before it answered on its port.'
        : `The server didn't answer on port ${port}: ${message(error)}`
    throw new Error(`${why} Its output:\n${log.stdout}`)
  }
}

/** The agent's tools on `box`, each reported to `watch`. */
export function agentTools(box: Sandbox, watch: Watch): ToolSet {
  const tools: ToolSet = {
    ...hermitboxTools(box, { allow: [...FILE_TOOLS] }),
    sandbox_shell: tool({
      description: `Run a shell command (sh) in /data, your working directory. It has ${limits.commandS} s; for a server, use sandbox_serve.`,
      inputSchema: z.object({ command: z.string().min(1).max(8000) }),
      execute: async ({ command }) => {
        const result = await box.run(shellCommand(command), {
          timeout: limits.commandS,
        })
        return {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          ...(result.timedOut
            ? { note: `Stopped after ${limits.commandS} s.` }
            : {}),
        }
      },
    }),
    sandbox_serve: tool({
      description:
        'Start a server that listens on a port on 0.0.0.0, and get a public URL for it once it answers. It keeps running between messages and starts again whenever the computer wakes. Give the URL to the user.',
      inputSchema: z.object({
        command: z.string().min(1).max(2000),
        port: z.number().int().min(FIRST_PORT).max(LAST_PORT),
      }),
      execute: async ({ command, port }) => {
        const served = await serve(box, command, port)
        watch.served(port, served.url)
        return served
      },
    }),
  }
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => [
      name,
      {
        ...definition,
        execute: async (input: unknown, options: { toolCallId: string }) => {
          watch.called(options.toolCallId, name, input)
          try {
            const output = clip(
              await definition.execute?.(input, options as never),
            )
            const failed =
              !!output &&
              typeof output === 'object' &&
              'error' in (output as object)
            watch.returned(options.toolCallId, name, output, failed)
            return output
          } catch (error) {
            const output = { error: clip(message(error)) }
            watch.returned(options.toolCallId, name, output, true)
            return output
          }
        },
      },
    ]),
  ) as ToolSet
}
