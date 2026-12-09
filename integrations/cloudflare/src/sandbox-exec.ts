// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Container command execution with timeout enforcement, live process signaling,
 * and symlink-safe no-follow POSIX shell file fallback when `@cloudflare/sandbox`
 * shim endpoints are absent from an image.
 *
 * This module owns no Durable Object storage or HTTP routing (`worker/sandbox.ts`,
 * `agent-http.ts`).
 */

import {
  ContainerBackendError,
  type ContainerExecRequest,
  type ContainerExecResult,
} from 'hermitbox/backend'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'

export const DEFAULT_SANDBOX_DATA_DIR = '/data'

/**
 * The CA that signs HTTPS Cloudflare's runtime intercepts (`interceptHttps`,
 * on whenever egress has an allowlist or a denylist), which the container must
 * trust: the path `@cloudflare/containers`' README gives.
 */
export const INTERCEPT_CA_PATH =
  '/etc/cloudflare/certs/cloudflare-containers-ca.crt'

/**
 * Makes package tools trust the intercept CA in every command: Node (npm,
 * npx, Wrangler) adds it to its roots, and pip and Python's requests use it.
 * The boot entrypoint's copy into the system bundle didn't reach pip on a live
 * container. Every HTTPS request out of a container with `interceptHttps` is
 * signed by it.
 */
export function interceptCaEnv(
  interceptHttps: boolean,
): Record<string, string> {
  return interceptHttps
    ? {
        NODE_EXTRA_CA_CERTS: INTERCEPT_CA_PATH,
        PIP_CERT: INTERCEPT_CA_PATH,
        REQUESTS_CA_BUNDLE: INTERCEPT_CA_PATH,
      }
    : {}
}

/** A command's environment: the sandbox's, under the command's own. */
export function withSandboxEnv(
  sandboxEnv: Record<string, string> | undefined,
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  return sandboxEnv || env ? { ...sandboxEnv, ...env } : undefined
}

/**
 * Appends the CA in `$1` to the system bundle of Debian, Ubuntu and Alpine
 * (and of RHEL) once, so curl, git, OpenSSL and pip trust intercepted HTTPS.
 */
const TRUST_CA_SH =
  'ca="$1"; shift; if [ -r "$ca" ]; then for b in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt; do if [ -w "$b" ] && ! grep -qF "$(sed -n 2p "$ca")" "$b"; then cat "$ca" >> "$b"; fi; done; fi'

/** IEEE Std 1003.1 / Linux `signal(7)` signal numbers understood across runtimes. */
const POSIX_SIGNALS = {
  HUP: 1,
  INT: 2,
  QUIT: 3,
  KILL: 9,
  USR1: 10,
  USR2: 12,
  TERM: 15,
} as const

const POSIX_SIGNAL_EXIT_BASE = 128
const TIMEOUT_GRACE_MS = 250

const EXIT_SYMLINK_BLOCKED = 42
const EXIT_NOT_DIRECTORY = 43
const EXIT_NOT_FOUND = 44

export type ExecOutputLike = {
  exitCode: number
  stdout: ArrayBuffer | Uint8Array
  stderr: ArrayBuffer | Uint8Array
}

export type ExecProcessLike = {
  readonly pid?: number
  readonly stdin?: WritableStream<Uint8Array> | null
  readonly stdout?: ReadableStream<Uint8Array> | null
  readonly stderr?: ReadableStream<Uint8Array> | null
  readonly exitCode?: Promise<number>
  output(): Promise<ExecOutputLike>
  kill(signal?: number): void
}

export type ExecCapableContainer = {
  exec(
    command: string[],
    options?: {
      cwd?: string
      env?: Record<string, string>
      stdin?: ReadableStream<Uint8Array> | 'pipe'
      stdout?: 'pipe' | 'ignore'
      stderr?: 'pipe' | 'ignore' | 'combined'
      signal?: AbortSignal
    },
  ): Promise<ExecProcessLike>
}

export type OutputChunk = {
  stream: 'stdout' | 'stderr'
  bytes: Uint8Array
}

export type SpawnCommandRequest = ContainerExecRequest & {
  stdinPipe?: boolean
  onOutput?: (chunk: OutputChunk) => void
}

export type SpawnedContainerProcess = {
  pid?: number
  promise: Promise<ContainerExecResult>
  signal(sig: string): Promise<void>
  writeStdin?(bytes: Uint8Array): Promise<void>
  closeStdin?(): Promise<void>
}

export type FallbackFileStatInfo = {
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  modified: number
}

export type FallbackContainerFileBridge = {
  readFile(path: string): Promise<Uint8Array>
  writeFile(path: string, data: Uint8Array): Promise<void>
  removeFile(path: string): Promise<void>
  stat(path: string): Promise<FallbackFileStatInfo>
  list(path: string): Promise<FallbackFileStatInfo[]>
  mkdir(path: string): Promise<void>
  move(from: string, to: string): Promise<void>
}

export function resolvePosixSignal(signal: string): number {
  const key = signal.trim().toUpperCase().replace(/^SIG/, '')
  const num = POSIX_SIGNALS[key as keyof typeof POSIX_SIGNALS]
  if (num === undefined) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Unsupported process signal "${signal}"`,
      signal,
    )
  }
  return num
}

export async function spawnContainerCommand(
  container: ExecCapableContainer,
  request: SpawnCommandRequest,
): Promise<SpawnedContainerProcess> {
  const cmd = Array.isArray(request.command)
    ? [...request.command]
    : ['sh', '-c', request.command]
  const startedAt = Date.now()
  const controller = new AbortController()
  const decoder = new TextDecoder()

  let timedOut = false
  let killed = false
  let lastSignalNum: number | undefined
  let settled = false
  let procRef: ExecProcessLike | undefined
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let forceResolve: ((result: ContainerExecResult) => void) | undefined
  let stdoutText = ''
  let stderrText = ''
  let stdoutTruncated = false
  let stderrTruncated = false
  let cancelStreams: (() => void) | undefined

  const finishTimeoutOrKill = (): ContainerExecResult => ({
    code: POSIX_SIGNAL_EXIT_BASE + (lastSignalNum ?? POSIX_SIGNALS.KILL),
    stdout: stdoutText,
    stderr: stderrText,
    stdoutTruncated,
    stderrTruncated,
    timedOut,
    killed: killed || timedOut,
    durationMs: Math.max(0, Date.now() - startedAt),
  })

  if (request.timeoutSeconds !== undefined && request.timeoutSeconds > 0) {
    const deadlineMs = Math.max(
      1,
      Math.round(request.timeoutSeconds * SDK_DEFAULTS.secondMs),
    )
    timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killed = true
      lastSignalNum = POSIX_SIGNALS.KILL
      try {
        procRef?.kill(POSIX_SIGNALS.KILL)
      } catch {
        // Process may already have exited before signal delivery.
      }
      controller.abort()
      graceTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          cancelStreams?.()
          forceResolve?.(finishTimeoutOrKill())
        }
      }, TIMEOUT_GRACE_MS)
    }, deadlineMs)
  }

  let stdinOption: ReadableStream<Uint8Array> | 'pipe' | undefined
  if (request.stdinPipe) {
    stdinOption = 'pipe'
  } else if (request.stdin !== undefined) {
    const raw =
      typeof request.stdin === 'string'
        ? new TextEncoder().encode(request.stdin)
        : request.stdin
    stdinOption = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(raw)
        c.close()
      },
    })
  }

  try {
    procRef = await container.exec(cmd, {
      cwd: request.cwd ?? DEFAULT_SANDBOX_DATA_DIR,
      env: request.env ? { ...request.env } : undefined,
      stdin: stdinOption,
      stdout: 'pipe',
      stderr: 'pipe',
      signal: controller.signal,
    })
  } catch (error) {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (graceTimer) clearTimeout(graceTimer)
    if (timedOut || killed) {
      settled = true
      return {
        promise: Promise.resolve(finishTimeoutOrKill()),
        signal: async () => undefined,
      }
    }
    throw error
  }

  const proc = procRef
  let writeStdin: ((bytes: Uint8Array) => Promise<void>) | undefined
  let closeStdin: (() => Promise<void>) | undefined
  if (request.stdinPipe) {
    if (!proc.stdin) {
      try {
        proc.kill(POSIX_SIGNALS.KILL)
      } catch {
        // Best-effort cleanup if process started without a writable stdin.
      }
      controller.abort()
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      throw new ContainerBackendError(
        'unsupported_capability',
        'Process stdin piping is unavailable on this runtime',
        'stdin',
      )
    }
    const writer = proc.stdin.getWriter()
    let stdinClosed = false
    let stdinQueue = Promise.resolve()
    writeStdin = (bytes) => {
      const next = stdinQueue.then(async () => {
        if (stdinClosed || settled) {
          throw new ContainerBackendError(
            'not_running',
            'Process stdin stream is already closed',
          )
        }
        await writer.write(bytes)
      })
      stdinQueue = next.catch(() => undefined)
      return next
    }
    closeStdin = () => {
      const next = stdinQueue.then(async () => {
        if (stdinClosed) return
        stdinClosed = true
        await writer.close()
      })
      stdinQueue = next.catch(() => undefined)
      return next
    }
  }

  const appendCapture = (stream: 'stdout' | 'stderr', text: string) => {
    if (!text) return
    const cap = SDK_DEFAULTS.captureBytes
    if (stream === 'stdout') {
      const remaining = cap - stdoutText.length
      if (remaining > 0) {
        stdoutText += text.slice(0, remaining)
      }
      if (remaining < text.length) {
        stdoutTruncated = true
      }
    } else {
      const remaining = cap - stderrText.length
      if (remaining > 0) {
        stderrText += text.slice(0, remaining)
      }
      if (remaining < text.length) {
        stderrTruncated = true
      }
    }
  }

  const runPromise = (async (): Promise<ContainerExecResult> => {
    try {
      if (proc.stdout && proc.stderr && proc.exitCode) {
        const outReader = proc.stdout.getReader()
        const errReader = proc.stderr.getReader()
        cancelStreams = () => {
          void outReader.cancel().catch(() => undefined)
          void errReader.cancel().catch(() => undefined)
        }
        const pump = async (
          stream: 'stdout' | 'stderr',
          reader: ReadableStreamDefaultReader<Uint8Array>,
        ) => {
          const streamDecoder = new TextDecoder()
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              if (value) {
                const bytes =
                  value instanceof Uint8Array ? value : new Uint8Array(value)
                if (bytes.byteLength > 0) {
                  request.onOutput?.({ stream, bytes })
                  appendCapture(
                    stream,
                    streamDecoder.decode(bytes, { stream: true }),
                  )
                }
              }
            }
            appendCapture(stream, streamDecoder.decode())
          } catch (error) {
            if (!timedOut && !killed) throw error
          }
        }
        const outPump = pump('stdout', outReader)
        const errPump = pump('stderr', errReader)
        const exitCode = await proc.exitCode
        if (killed || timedOut) {
          let drainTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            Promise.all([outPump, errPump]),
            new Promise<void>((resolve) => {
              drainTimer = setTimeout(() => {
                cancelStreams?.()
                resolve()
              }, TIMEOUT_GRACE_MS)
            }),
          ])
          if (drainTimer) clearTimeout(drainTimer)
        } else {
          await Promise.all([outPump, errPump])
        }
        settled = true
        return {
          code: exitCode,
          stdout: stdoutText,
          stderr: stderrText,
          stdoutTruncated,
          stderrTruncated,
          timedOut,
          killed: killed || timedOut,
          durationMs: Math.max(0, Date.now() - startedAt),
        }
      }

      const out = await proc.output()
      settled = true
      const outBytes =
        out.stdout instanceof Uint8Array
          ? out.stdout
          : new Uint8Array(out.stdout)
      const errBytes =
        out.stderr instanceof Uint8Array
          ? out.stderr
          : new Uint8Array(out.stderr)
      if (outBytes.byteLength > 0) {
        request.onOutput?.({ stream: 'stdout', bytes: outBytes })
      }
      if (errBytes.byteLength > 0) {
        request.onOutput?.({ stream: 'stderr', bytes: errBytes })
      }
      appendCapture('stdout', decoder.decode(outBytes))
      appendCapture('stderr', decoder.decode(errBytes))
      return {
        code: out.exitCode,
        stdout: stdoutText,
        stderr: stderrText,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        killed: killed || timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
      }
    } catch (error) {
      settled = true
      if (timedOut || killed) return finishTimeoutOrKill()
      throw error
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
    }
  })()

  const gracePromise = new Promise<ContainerExecResult>((resolve) => {
    forceResolve = resolve
  })

  return {
    pid: proc.pid,
    promise: Promise.race([runPromise, gracePromise]),
    writeStdin,
    closeStdin,
    signal: async (sig: string) => {
      const sigNum = resolvePosixSignal(sig)
      if (settled) return
      killed = true
      lastSignalNum = sigNum
      try {
        proc.kill(sigNum)
      } catch {
        // Process may already have terminated.
      }
      if (sigNum === POSIX_SIGNALS.KILL) {
        controller.abort()
        cancelStreams?.()
        if (!graceTimer) {
          graceTimer = setTimeout(() => {
            if (!settled) {
              settled = true
              cancelStreams?.()
              forceResolve?.(finishTimeoutOrKill())
            }
          }, TIMEOUT_GRACE_MS)
        }
      }
    },
  }
}

export async function executeContainerCommand(
  container: ExecCapableContainer,
  request: ContainerExecRequest,
): Promise<ContainerExecResult> {
  const handle = await spawnContainerCommand(container, request)
  return handle.promise
}

const NOFOLLOW_SH_HELPERS = `
set -eu
EXIT_SYMLINK=${EXIT_SYMLINK_BLOCKED}
EXIT_NOT_DIR=${EXIT_NOT_DIRECTORY}
EXIT_NOT_FOUND=${EXIT_NOT_FOUND}

resolve_rel() {
  root="$1"
  rel="$2"
  if [ -L "$root" ]; then
    exit "$EXIT_SYMLINK"
  fi
  cur="$root"
  old_ifs="$IFS"
  IFS="/"
  set -f
  for seg in $rel; do
    [ -n "$seg" ] || continue
    [ "$seg" = "." ] && continue
    [ "$seg" = ".." ] && { IFS="$old_ifs"; set +f; exit "$EXIT_SYMLINK"; }
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      IFS="$old_ifs"
      set +f
      exit "$EXIT_SYMLINK"
    fi
  done
  IFS="$old_ifs"
  set +f
  printf '%s' "$cur"
}

mkdir_nofollow() {
  root="$1"
  rel="$2"
  if [ -L "$root" ]; then
    exit "$EXIT_SYMLINK"
  fi
  if [ ! -e "$root" ]; then
    mkdir -p -- "$root"
  elif [ ! -d "$root" ]; then
    exit "$EXIT_NOT_DIR"
  fi
  cur="$root"
  old_ifs="$IFS"
  IFS="/"
  set -f
  for seg in $rel; do
    [ -n "$seg" ] || continue
    [ "$seg" = "." ] && continue
    [ "$seg" = ".." ] && { IFS="$old_ifs"; set +f; exit "$EXIT_SYMLINK"; }
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      IFS="$old_ifs"
      set +f
      exit "$EXIT_SYMLINK"
    fi
    if [ ! -e "$cur" ]; then
      mkdir -- "$cur"
    elif [ ! -d "$cur" ]; then
      IFS="$old_ifs"
      set +f
      exit "$EXIT_NOT_DIR"
    fi
  done
  IFS="$old_ifs"
  set +f
}
`

function normalizeRelativeSegments(rootDir: string, rawPath: string): string {
  if (rawPath.includes('\0')) {
    throw new ContainerBackendError(
      'unsupported_capability',
      'File paths must not contain NUL bytes',
    )
  }
  const cleanRoot = rootDir.replace(/\/+$/, '') || '/'
  const normalized = rawPath.replaceAll('\\', '/').replace(/\/+$/, '') || '/'
  let rel: string
  if (normalized === cleanRoot) {
    rel = ''
  } else if (normalized.startsWith(`${cleanRoot}/`)) {
    rel = normalized.slice(cleanRoot.length + 1)
  } else {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Path "${rawPath}" escapes sandbox data directory`,
    )
  }
  const parts = rel.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (parts.some((seg) => seg === '..')) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Path "${rawPath}" escapes sandbox data directory`,
    )
  }
  return parts.join('/')
}

function parentRel(rel: string): string {
  const idx = rel.lastIndexOf('/')
  return idx <= 0 ? '' : rel.slice(0, idx)
}

function baseName(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function throwForShellFailure(
  out: ExecOutputLike,
  path: string,
  decoder: TextDecoder,
): never {
  if (out.exitCode === EXIT_SYMLINK_BLOCKED) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Refusing symlink traversal at "${path}"`,
      path,
    )
  }
  if (out.exitCode === EXIT_NOT_DIRECTORY) {
    throw new ContainerBackendError(
      'unsupported_capability',
      `Parent path for "${path}" is not a directory`,
      path,
    )
  }
  if (out.exitCode === EXIT_NOT_FOUND) {
    throw new ContainerBackendError('not_found', `File not found: ${path}`)
  }
  throw new ContainerBackendError(
    'backend_failed',
    decoder.decode(out.stderr).trim() || `File operation failed for ${path}`,
  )
}

export function createNoFollowFallbackFiles(
  container: ExecCapableContainer,
  rootDir = DEFAULT_SANDBOX_DATA_DIR,
): FallbackContainerFileBridge {
  const cleanRoot = rootDir.replace(/\/+$/, '') || '/'
  const decoder = new TextDecoder()

  const runShell = async (
    scriptBody: string,
    args: string[],
    stdin?: ReadableStream<Uint8Array>,
  ): Promise<ExecOutputLike> => {
    const proc = await container.exec(
      ['sh', '-c', `${NOFOLLOW_SH_HELPERS}\n${scriptBody}`, '_', ...args],
      {
        stdin,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    return proc.output()
  }

  return {
    readFile: async (path) => {
      const rel = normalizeRelativeSegments(cleanRoot, path)
      const out = await runShell(
        `
        target=$(resolve_rel "$1" "$2")
        [ -e "$target" ] || exit "$EXIT_NOT_FOUND"
        [ -f "$target" ] || exit "$EXIT_NOT_FOUND"
        cat -- "$target"
        `,
        [cleanRoot, rel],
      )
      if (out.exitCode !== 0) throwForShellFailure(out, path, decoder)
      return out.stdout instanceof Uint8Array
        ? out.stdout
        : new Uint8Array(out.stdout)
    },
    writeFile: async (path, data) => {
      const rel = normalizeRelativeSegments(cleanRoot, path)
      if (!rel) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Cannot overwrite sandbox root directory as a file',
        )
      }
      const parent = parentRel(rel)
      const stdin = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data)
          controller.close()
        },
      })
      const out = await runShell(
        `
        mkdir_nofollow "$1" "$3"
        target=$(resolve_rel "$1" "$2")
        if [ -L "$target" ]; then exit "$EXIT_SYMLINK"; fi
        cat > "$target"
        `,
        [cleanRoot, rel, parent],
        stdin,
      )
      if (out.exitCode !== 0) throwForShellFailure(out, path, decoder)
    },
    removeFile: async (path) => {
      const rel = normalizeRelativeSegments(cleanRoot, path)
      if (!rel) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Cannot remove sandbox root directory',
        )
      }
      const out = await runShell(
        `
        target=$(resolve_rel "$1" "$2")
        rm -f -- "$target"
        `,
        [cleanRoot, rel],
      )
      if (out.exitCode !== 0) throwForShellFailure(out, path, decoder)
    },
    stat: async (path) => {
      const rel = normalizeRelativeSegments(cleanRoot, path)
      const out = await runShell(
        `
        target=$(resolve_rel "$1" "$2")
        [ -e "$target" ] || exit "$EXIT_NOT_FOUND"
        stat -c '%F\t%s\t%Y' -- "$target"
        `,
        [cleanRoot, rel],
      )
      if (out.exitCode !== 0) throwForShellFailure(out, path, decoder)
      const [rawKind, rawSize, rawMtime] = decoder
        .decode(out.stdout)
        .trim()
        .split('\t')
      return {
        name: baseName(path),
        kind: rawKind?.includes('directory') ? 'directory' : 'file',
        size: Number(rawSize ?? 0),
        modified: Number(rawMtime ?? 0),
      }
    },
    list: async (path) => {
      const rel = normalizeRelativeSegments(cleanRoot, path)
      const out = await runShell(
        `
        target=$(resolve_rel "$1" "$2")
        [ -d "$target" ] || exit "$EXIT_NOT_FOUND"
        ls -1pA -- "$target"
        `,
        [cleanRoot, rel],
      )
      if (out.exitCode === EXIT_SYMLINK_BLOCKED) {
        throwForShellFailure(out, path, decoder)
      }
      if (out.exitCode !== 0) return []
      return decoder
        .decode(out.stdout)
        .split('\n')
        .filter(Boolean)
        .map((line) => ({
          name: line.endsWith('/') ? line.slice(0, -1) : line,
          kind: line.endsWith('/') ? ('directory' as const) : ('file' as const),
          size: 0,
          modified: 0,
        }))
    },
    mkdir: async (path) => {
      const rel = normalizeRelativeSegments(cleanRoot, path)
      const out = await runShell('mkdir_nofollow "$1" "$2"', [cleanRoot, rel])
      if (out.exitCode !== 0) throwForShellFailure(out, path, decoder)
    },
    move: async (from, to) => {
      const fromRel = normalizeRelativeSegments(cleanRoot, from)
      const toRel = normalizeRelativeSegments(cleanRoot, to)
      if (!fromRel || !toRel) {
        throw new ContainerBackendError(
          'unsupported_capability',
          'Cannot move the sandbox root directory',
        )
      }
      const toParent = parentRel(toRel)
      const out = await runShell(
        `
        src=$(resolve_rel "$1" "$2")
        [ -e "$src" ] || exit "$EXIT_NOT_FOUND"
        mkdir_nofollow "$1" "$4"
        dst=$(resolve_rel "$1" "$3")
        if [ -L "$dst" ]; then exit "$EXIT_SYMLINK"; fi
        mv -- "$src" "$dst"
        `,
        [cleanRoot, fromRel, toRel, toParent],
      )
      if (out.exitCode !== 0)
        throwForShellFailure(out, `${from} -> ${to}`, decoder)
    },
  }
}

export const RESTORE_READY_MARKER = '/tmp/.hermitbox-restored'

/**
 * Where `@cloudflare/sandbox` runs its helper for `Files` and `DirectoryBackup`
 * (`SHIM_PATH` in the package, which it doesn't export; its README's
 * Requirements). An image without it, such as `cloudflare/debian-trixie`,
 * takes the shell and `tar` paths instead.
 */
export const SANDBOX_SHIM_PATH = '/usr/local/bin/sandbox-shim'

/** Whether the running container's image ships `sandbox-shim`. */
export async function probeSandboxShim(
  container: ExecCapableContainer,
): Promise<boolean> {
  const proc = await container.exec(
    ['sh', '-c', 'test -x "$1"', 'hermitbox-shim-probe', SANDBOX_SHIM_PATH],
    { stdout: 'ignore', stderr: 'ignore' },
  )
  return (await proc.output()).exitCode === 0
}

/**
 * Files through which a sleep asks the boot shell to hold the container after
 * its workload exits, so `/data` can be saved with whatever the workload wrote
 * on its way out: `requested` asks, `quiesced` answers, `child` holds the
 * workload's pid, and `resume` starts the workload again in a held container.
 */
export type SleepMarkers = {
  requested: string
  quiesced: string
  child: string
  resume: string
}

export const SLEEP_MARKERS: SleepMarkers = {
  requested: '/tmp/.hermitbox-sleep-requested',
  quiesced: '/tmp/.hermitbox-sleep-quiesced',
  child: '/tmp/.hermitbox-workload-pid',
  resume: '/tmp/.hermitbox-sleep-resume',
}

const QUIESCE_POLL_MS = 100
const QUIESCE_AFTER_KILL_MS = 2 * SDK_DEFAULTS.secondMs
/** How long a resume waits for the boot shell to start the workload again. */
const RESUME_TIMEOUT_MS = 10 * SDK_DEFAULTS.secondMs

/**
 * The boot shell stays PID 1, runs the workload as its child, passes it
 * SIGTERM and SIGINT, and exits with its status. When a sleep asked for it, it
 * holds the container instead, with no timer: a Cloudflare Container's disk
 * ends with it, so only the Durable Object ends a held container, once `/data`
 * is recorded in R2, and a resume runs the workload again on the same disk.
 */
const SUPERVISE_SH = [
  'requested="$1"; quiesced="$2"; childfile="$3"; resume="$4"; shift 4',
  'set +e',
  `trap 'kill -TERM "$child" 2>/dev/null' TERM`,
  `trap 'kill -INT "$child" 2>/dev/null' INT`,
  'while :; do "$@" & child=$!',
  'echo "$child" > "$childfile"',
  'while :; do wait "$child"; code=$?; kill -0 "$child" 2>/dev/null || break; done',
  '[ -e "$requested" ] || exit "$code"',
  ': > "$quiesced"',
  'while [ ! -e "$resume" ]; do sleep 0.2; done',
  'rm -f "$resume" "$requested" "$quiesced"; done',
].join('; ')

export function buildBootEntrypoint(
  entrypoint: readonly string[] | undefined,
  options?: {
    workdir?: string
    waitForRestoreMarker?: string
    supervise?: SleepMarkers
    /** A CA to add to the system bundle before anything else runs. */
    trustCa?: string
  },
): string[] | undefined {
  if (!entrypoint?.length) {
    if (options?.waitForRestoreMarker) {
      throw new ContainerBackendError(
        'unsupported_capability',
        'Snapshot restoration on Cloudflare Containers requires an explicit entrypoint so the container waits for /data restoration before starting',
        'entrypoint',
        'Pass an explicit entrypoint (the Hermitbox SDK supplies one automatically) or run on a Hermitbox Linux host for pre-start snapshot mounts.',
      )
    }
    return undefined
  }
  const waitForRestoreMarker = options?.waitForRestoreMarker
  const workdir = options?.workdir
  const supervise = options?.supervise
  const trustCa = options?.trustCa
  if (!waitForRestoreMarker && !workdir && !supervise && !trustCa)
    return [...entrypoint]
  const parts = ['set -e']
  const args: string[] = []
  if (trustCa) {
    parts.push(TRUST_CA_SH)
    args.push(trustCa)
  }
  if (waitForRestoreMarker) {
    parts.push(
      'marker="$1"; shift; while [ ! -f "$marker" ]; do sleep 0.05; done; rm -f "$marker"',
    )
    args.push(waitForRestoreMarker)
  }
  if (workdir) {
    parts.push('workdir="$1"; shift; mkdir -p "$workdir" && cd "$workdir"')
    args.push(workdir)
  }
  if (supervise) {
    parts.push(SUPERVISE_SH)
    args.push(
      supervise.requested,
      supervise.quiesced,
      supervise.child,
      supervise.resume,
    )
  } else {
    parts.push('exec "$@"')
  }
  return [
    'sh',
    '-c',
    parts.join('; '),
    'hermitbox-boot',
    ...args,
    ...entrypoint,
  ]
}

async function execSucceeds(
  container: ExecCapableContainer,
  script: string,
  args: string[],
): Promise<boolean> {
  const proc = await container.exec(
    ['sh', '-c', script, 'hermitbox-sleep', ...args],
    { stdout: 'ignore', stderr: 'ignore' },
  )
  return (await proc.output()).exitCode === 0
}

/**
 * Asks a supervised workload to stop for a sleep: marks the request, calls
 * `signal` (which sends SIGTERM to PID 1), and waits up to `graceMs` for the
 * boot shell to report the workload gone, killing it after that. Resolves
 * whether the container is held with its workload stopped.
 */
export async function quiesceSupervisedWorkload(
  container: ExecCapableContainer,
  signal: () => Promise<void>,
  graceMs: number,
  markers: SleepMarkers = SLEEP_MARKERS,
): Promise<boolean> {
  const marked = await execSucceeds(container, 'test -s "$2" && : > "$1"', [
    markers.requested,
    markers.child,
  ])
  if (!marked) return false
  await signal()
  const quiesced = () =>
    execSucceeds(container, 'test -e "$1"', [markers.quiesced]).catch(
      () => false,
    )
  const pollUntil = async (deadline: number) => {
    while (Date.now() < deadline) {
      if (await quiesced()) return true
      await new Promise((resolve) => setTimeout(resolve, QUIESCE_POLL_MS))
    }
    return quiesced()
  }
  if (await pollUntil(Date.now() + graceMs)) return true
  await execSucceeds(container, 'kill -KILL "$(cat "$1")"', [
    markers.child,
  ]).catch(() => false)
  return pollUntil(Date.now() + QUIESCE_AFTER_KILL_MS)
}

/**
 * Starts the workload again in a container a sleep held, on the disk it left:
 * withdraws the sleep's request, asks the boot shell to resume when it holds
 * the container, and waits until it has. A container that isn't held is left
 * as it is.
 */
export async function resumeHeldWorkload(
  container: ExecCapableContainer,
  markers: SleepMarkers = SLEEP_MARKERS,
  timeoutMs = RESUME_TIMEOUT_MS,
): Promise<void> {
  const asked = await execSucceeds(
    container,
    'rm -f "$1"; if [ -e "$2" ]; then : > "$3"; fi',
    [markers.requested, markers.quiesced, markers.resume],
  )
  if (!asked) {
    throw new ContainerBackendError(
      'backend_failed',
      'Could not ask the held container to run its workload again',
    )
  }
  const deadline = Date.now() + timeoutMs
  while (await execSucceeds(container, 'test -e "$1"', [markers.quiesced])) {
    if (Date.now() >= deadline) {
      throw new ContainerBackendError(
        'backend_failed',
        'The held container did not run its workload again in time; /data is kept and a wake retries',
      )
    }
    await new Promise((resolve) => setTimeout(resolve, QUIESCE_POLL_MS))
  }
}
