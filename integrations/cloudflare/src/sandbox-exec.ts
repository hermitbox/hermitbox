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
  output(): Promise<ExecOutputLike>
  kill(signal?: number): void
}

export type ExecCapableContainer = {
  exec(
    command: string[],
    options?: {
      cwd?: string
      env?: Record<string, string>
      stdin?: ReadableStream<Uint8Array>
      stdout?: 'pipe' | 'ignore'
      stderr?: 'pipe' | 'ignore' | 'combined'
      signal?: AbortSignal
    },
  ): Promise<ExecProcessLike>
}

export type SpawnedContainerProcess = {
  pid?: number
  promise: Promise<ContainerExecResult>
  signal(sig: string): Promise<void>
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
  request: ContainerExecRequest,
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

  const finishTimeoutOrKill = (): ContainerExecResult => ({
    code: POSIX_SIGNAL_EXIT_BASE + (lastSignalNum ?? POSIX_SIGNALS.KILL),
    stdout: '',
    stderr: '',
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
          forceResolve?.(finishTimeoutOrKill())
        }
      }, TIMEOUT_GRACE_MS)
    }, deadlineMs)
  }

  try {
    procRef = await container.exec(cmd, {
      cwd: request.cwd ?? DEFAULT_SANDBOX_DATA_DIR,
      env: request.env ? { ...request.env } : undefined,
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
  const runPromise = (async (): Promise<ContainerExecResult> => {
    try {
      const out = await proc.output()
      settled = true
      const rawCode =
        (killed || timedOut) && out.exitCode === 0
          ? POSIX_SIGNAL_EXIT_BASE + (lastSignalNum ?? POSIX_SIGNALS.KILL)
          : out.exitCode
      return {
        code: rawCode,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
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
      if (sigNum === POSIX_SIGNALS.KILL) controller.abort()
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
