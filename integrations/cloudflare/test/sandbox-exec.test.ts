// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Real-process and real-filesystem tests for `sandbox-exec`: POSIX no-follow
 * symlink rejection across file fallback operations, command timeout killing,
 * and live process signal delivery via `Bun.spawn`.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContainerBackendError } from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  buildBootEntrypoint,
  createNoFollowFallbackFiles,
  type ExecCapableContainer,
  executeContainerCommand,
  handleAgentRequest,
  ProcessRegistry,
  quiesceSupervisedWorkload,
  resumeHeldWorkload,
  type SleepMarkers,
  spawnContainerCommand,
} from '../src/index.ts'

function createBunExecContainer(): ExecCapableContainer {
  return {
    exec: async (command, options) => {
      const stdinOpt =
        options?.stdin === 'pipe'
          ? 'pipe'
          : options?.stdin
            ? new Uint8Array(await new Response(options.stdin).arrayBuffer())
            : 'ignore'
      const proc = Bun.spawn(command, {
        cwd: options?.cwd,
        env: options?.env ? { ...process.env, ...options.env } : undefined,
        stdin: stdinOpt,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (options?.signal) {
        if (options.signal.aborted) {
          proc.kill(9)
        } else {
          options.signal.addEventListener('abort', () => proc.kill(9), {
            once: true,
          })
        }
      }
      const fileSink =
        stdinOpt === 'pipe' && proc.stdin && typeof proc.stdin === 'object'
          ? proc.stdin
          : undefined
      const writableStdin = fileSink
        ? new WritableStream<Uint8Array>({
            async write(chunk) {
              await fileSink.write(chunk)
            },
            async close() {
              await fileSink.end()
            },
          })
        : null
      return {
        pid: proc.pid,
        stdin: writableStdin,
        stdout: proc.stdout as unknown as ReadableStream<Uint8Array>,
        stderr: proc.stderr as unknown as ReadableStream<Uint8Array>,
        exitCode: proc.exited,
        kill: (signalNum) => {
          proc.kill(signalNum)
        },
        output: async () => {
          const [exitCode, stdoutBuf, stderrBuf] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).arrayBuffer(),
            new Response(proc.stderr).arrayBuffer(),
          ])
          return {
            exitCode,
            stdout: new Uint8Array(stdoutBuf),
            stderr: new Uint8Array(stderrBuf),
          }
        },
      }
    },
  }
}

const tempRoots: string[] = []

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempSandboxDirs() {
  const base = await mkdtemp(join(tmpdir(), 'hbx-cf-exec-'))
  tempRoots.push(base)
  const dataDir = join(base, 'data')
  const outsideDir = join(base, 'outside')
  await mkdir(dataDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(outsideDir, 'secret.txt'), 'host-secret\n')
  return { base, dataDir, outsideDir }
}

async function expectSymlinkError(promise: Promise<unknown>) {
  let caught: unknown
  try {
    await promise
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(ContainerBackendError)
  expect((caught as ContainerBackendError).code).toBe('unsupported_capability')
}

describe('sandbox-exec fallback files and live execution', () => {
  test('rejects symlink traversal across every file fallback operation while allowing regular files', async () => {
    const { dataDir, outsideDir } = await makeTempSandboxDirs()
    const files = createNoFollowFallbackFiles(createBunExecContainer(), dataDir)

    await files.writeFile(
      join(dataDir, 'sub/ok.txt'),
      new TextEncoder().encode('hello-safe'),
    )
    expect(
      new TextDecoder().decode(
        await files.readFile(join(dataDir, 'sub/ok.txt')),
      ),
    ).toBe('hello-safe')
    const st = await files.stat(join(dataDir, 'sub/ok.txt'))
    expect(st.kind).toBe('file')
    expect(st.size).toBe(10)

    const listed = await files.list(join(dataDir, 'sub'))
    expect(listed.map((entry) => entry.name)).toEqual(['ok.txt'])

    await files.move(
      join(dataDir, 'sub/ok.txt'),
      join(dataDir, 'sub/moved.txt'),
    )
    expect(
      new TextDecoder().decode(
        await files.readFile(join(dataDir, 'sub/moved.txt')),
      ),
    ).toBe('hello-safe')

    await symlink(outsideDir, join(dataDir, 'outside-link'))
    await symlink(join(outsideDir, 'secret.txt'), join(dataDir, 'file-link'))
    await symlink(
      join(outsideDir, 'missing.txt'),
      join(dataDir, 'dangling-link'),
    )

    await expectSymlinkError(
      files.readFile(join(dataDir, 'outside-link/secret.txt')),
    )
    await expectSymlinkError(files.readFile(join(dataDir, 'file-link')))
    await expectSymlinkError(
      files.writeFile(
        join(dataDir, 'outside-link/pwned.txt'),
        new TextEncoder().encode('x'),
      ),
    )
    await expectSymlinkError(
      files.writeFile(
        join(dataDir, 'dangling-link'),
        new TextEncoder().encode('x'),
      ),
    )
    await expectSymlinkError(
      files.stat(join(dataDir, 'outside-link/secret.txt')),
    )
    await expectSymlinkError(files.list(join(dataDir, 'outside-link')))
    await expectSymlinkError(files.mkdir(join(dataDir, 'outside-link/nested')))
    await expectSymlinkError(
      files.removeFile(join(dataDir, 'outside-link/secret.txt')),
    )
    await expectSymlinkError(
      files.move(
        join(dataDir, 'sub/moved.txt'),
        join(dataDir, 'outside-link/stolen.txt'),
      ),
    )
    await expectSymlinkError(
      files.move(
        join(dataDir, 'outside-link/secret.txt'),
        join(dataDir, 'sub/leak.txt'),
      ),
    )

    expect(await readFile(join(outsideDir, 'secret.txt'), 'utf8')).toBe(
      'host-secret\n',
    )
  })

  test('kills timed-out commands and delivers signals to live spawned processes', async () => {
    const { dataDir } = await makeTempSandboxDirs()
    const container = createBunExecContainer()

    const started = Date.now()
    const timed = await executeContainerCommand(container, {
      command: ['sh', '-c', 'exec sleep 30'],
      cwd: dataDir,
      timeoutSeconds: 0.2,
    })
    expect(timed.timedOut).toBe(true)
    expect(timed.killed).toBe(true)
    expect(timed.code).not.toBe(0)
    expect(Date.now() - started).toBeLessThan(3000)

    const live = await spawnContainerCommand(container, {
      command: ['sh', '-c', 'exec sleep 30'],
      cwd: dataDir,
    })
    expect(live.pid).toBeGreaterThan(0)
    await live.signal('SIGTERM')
    const exited = await live.promise
    expect(exited.killed).toBe(true)
    expect(exited.timedOut).toBe(false)
  })

  test('pipes interactive stdin writes and closes cleanly before exit', async () => {
    const { dataDir } = await makeTempSandboxDirs()
    const container = createBunExecContainer()

    const handle = await spawnContainerCommand(container, {
      command: ['cat'],
      cwd: dataDir,
      stdinPipe: true,
    })
    expect(handle.writeStdin).toBeDefined()
    expect(handle.closeStdin).toBeDefined()
    await handle.writeStdin?.(new TextEncoder().encode('hello-from-stdin\n'))
    await handle.closeStdin?.()
    const out = await handle.promise
    expect(out.code).toBe(0)
    expect(out.stdout).toBe('hello-from-stdin\n')
  })

  test('emits incremental output chunks before a long-running process exits', async () => {
    const { dataDir } = await makeTempSandboxDirs()
    const container = createBunExecContainer()

    let resolveReady: () => void = () => undefined
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const seen: string[] = []
    const decoder = new TextDecoder()

    const handle = await spawnContainerCommand(container, {
      command: ['sh', '-c', 'printf "ready\\n"; exec sleep 30'],
      cwd: dataDir,
      onOutput: (chunk) => {
        if (chunk.stream === 'stdout') {
          const text = decoder.decode(chunk.bytes)
          seen.push(text)
          if (seen.join('').includes('ready\n')) resolveReady()
        }
      },
    })

    let resolvedWhileRunning = false
    const raceWinner = await Promise.race([
      readyPromise.then(() => {
        resolvedWhileRunning = true
        return 'ready'
      }),
      handle.promise.then(() => 'exited'),
    ])
    expect(raceWinner).toBe('ready')
    expect(resolvedWhileRunning).toBe(true)

    await handle.signal('SIGTERM')
    const result = await handle.promise
    expect(result.killed).toBe(true)
    expect(result.stdout).toContain('ready\n')
  })

  test('buildBootEntrypoint gates startup on restore marker and preserves workdir and argv', async () => {
    expect(buildBootEntrypoint(undefined, { workdir: '/data' })).toBeUndefined()
    expect(() =>
      buildBootEntrypoint(undefined, { waitForRestoreMarker: '/tmp/marker' }),
    ).toThrow(/explicit entrypoint/)
    expect(buildBootEntrypoint(['echo', 'ok'])).toEqual(['echo', 'ok'])

    const { dataDir, outsideDir } = await makeTempSandboxDirs()
    const freshWorkdir = join(outsideDir, 'new-data-dir')
    const markerPath = join(outsideDir, 'nested', '.hermitbox-restored')
    const direct = buildBootEntrypoint(['sh', '-c', 'pwd'], {
      workdir: freshWorkdir,
    })
    expect(direct).toBeDefined()
    const directProc = Bun.spawn(direct ?? [], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await directProc.exited).toBe(0)
    expect((await new Response(directProc.stdout).text()).trim()).toBe(
      freshWorkdir,
    )

    const gated = buildBootEntrypoint(
      ['sh', '-c', 'printf "%s|%s" "$(pwd)" "$1"', 'arg0', 'value with spaces'],
      { workdir: dataDir, waitForRestoreMarker: markerPath },
    )
    expect(gated).toBeDefined()
    const gatedProc = Bun.spawn(gated ?? [], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    await Bun.sleep(100)
    await mkdir(join(outsideDir, 'nested'), { recursive: true })
    await writeFile(markerPath, '')
    expect(await gatedProc.exited).toBe(0)
    expect(await new Response(gatedProc.stdout).text()).toBe(
      `${dataDir}|value with spaces`,
    )
    await expect(readFile(markerPath)).rejects.toThrow()
  })

  test('reports stdoutTruncated and stderrTruncated beyond captureBytes in executeContainerCommand', async () => {
    const { dataDir } = await makeTempSandboxDirs()
    const container = createBunExecContainer()
    const overBytes = SDK_DEFAULTS.captureBytes + 2048

    const stdoutRes = await executeContainerCommand(container, {
      command: ['node', '-e', `process.stdout.write("x".repeat(${overBytes}))`],
      cwd: dataDir,
    })
    expect(stdoutRes.code).toBe(0)
    expect(stdoutRes.stdout.length).toBe(SDK_DEFAULTS.captureBytes)
    expect(stdoutRes.stdoutTruncated).toBe(true)
    expect(stdoutRes.stderrTruncated).toBe(false)

    const stderrRes = await executeContainerCommand(container, {
      command: ['node', '-e', `process.stderr.write("e".repeat(${overBytes}))`],
      cwd: dataDir,
    })
    expect(stderrRes.code).toBe(0)
    expect(stderrRes.stderr.length).toBe(SDK_DEFAULTS.captureBytes)
    expect(stderrRes.stdoutTruncated).toBe(false)
    expect(stderrRes.stderrTruncated).toBe(true)
  })

  test('preserves actual zero exit code after a handled signal in streaming and buffered modes', async () => {
    const { dataDir } = await makeTempSandboxDirs()
    const streaming = await spawnContainerCommand(createBunExecContainer(), {
      command: [
        'node',
        '-e',
        'process.on("SIGUSR1", () => { process.stdout.write("handled\\n"); process.exit(0) }); console.log("armed"); setTimeout(() => {}, 5000)',
      ],
      cwd: dataDir,
      onOutput: (chunk) => {
        if (chunk.stream === 'stdout') {
          const text = new TextDecoder().decode(chunk.bytes)
          if (text.includes('armed')) {
            void streaming.signal('SIGUSR1')
          }
        }
      },
    })
    const streamedResult = await streaming.promise
    expect(streamedResult.code).toBe(0)
    expect(streamedResult.stdout).toContain('handled')

    let resolveOutput:
      | ((out: {
          exitCode: number
          stdout: Uint8Array
          stderr: Uint8Array
        }) => void)
      | undefined
    const bufferedContainer: ExecCapableContainer = {
      exec: async () => ({
        pid: 42,
        kill: () => {
          resolveOutput?.({
            exitCode: 0,
            stdout: new TextEncoder().encode('buffered-ok'),
            stderr: new Uint8Array(),
          })
        },
        output: () =>
          new Promise((resolve) => {
            resolveOutput = resolve
          }),
      }),
    }
    const buffered = await spawnContainerCommand(bufferedContainer, {
      command: ['mock'],
      cwd: dataDir,
    })
    await buffered.signal('USR1')
    const bufferedResult = await buffered.promise
    expect(bufferedResult.code).toBe(0)
    expect(bufferedResult.stdout).toBe('buffered-ok')
  })

  test('fences agent mutations at execution time when generation advances mid-body', async () => {
    const delayedRequest = (
      url: string,
      method: string,
      payload: string | Uint8Array,
      beforeBody: () => void,
    ) => {
      const bytes =
        typeof payload === 'string'
          ? new TextEncoder().encode(payload)
          : payload
      let sent = false
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            sent = true
            await Promise.resolve()
            beforeBody()
            controller.enqueue(bytes)
            controller.close()
          }
        },
      })
      return new Request(url, { method, body })
    }

    let currentGeneration = 1
    let spawnCalls = 0
    let writeFileCalls = 0
    let mkdirCalls = 0
    let signalCalls = 0
    let resolveProc: (() => void) | undefined

    const { dataDir } = await makeTempSandboxDirs()
    try {
      const registry = new ProcessRegistry()
      const baseFiles = createNoFollowFallbackFiles(
        createBunExecContainer(),
        dataDir,
      )
      const runtimeFor = (expectedGeneration: number) => ({
        exec: async () => {
          throw new Error('unexpected exec call')
        },
        spawn: async () => {
          spawnCalls += 1
          return {
            view: {
              id: `proc-${spawnCalls}`,
              command: 'sleep',
              status: 'running' as const,
            },
            promise: new Promise<{
              code: number
              stdout: string
              stderr: string
              timedOut: boolean
              killed: boolean
              durationMs: number
            }>((resolve) => {
              resolveProc = () =>
                resolve({
                  code: 0,
                  stdout: '',
                  stderr: '',
                  timedOut: false,
                  killed: false,
                  durationMs: 0,
                })
            }),
            writeStdin: async () => {},
            closeStdin: async () => {},
            signal: async () => {
              signalCalls += 1
            },
          }
        },
        files: {
          ...baseFiles,
          writeFile: async () => {
            writeFileCalls += 1
          },
          mkdir: async () => {
            mkdirCalls += 1
          },
        },
        guardMutation: async <T>(fn: () => Promise<T>): Promise<T> => {
          if (currentGeneration !== expectedGeneration) {
            throw new ContainerBackendError(
              'generation_fenced',
              'Sandbox generation advanced before execution',
            )
          }
          return fn()
        },
      })

      const initialSpawn = await handleAgentRequest(
        new Request('http://container/_hermitbox/processes', {
          method: 'POST',
          body: JSON.stringify({ command: ['sleep', '10'] }),
        }),
        runtimeFor(1),
        registry,
      )
      expect(initialSpawn.status).toBe(StatusCodes.OK)
      const started = (await initialSpawn.json()) as { id: string }
      expect(spawnCalls).toBe(1)

      const okWrite = await handleAgentRequest(
        delayedRequest(
          'http://container/_hermitbox/files/content?path=matched.txt',
          'PUT',
          'ok',
          () => {},
        ),
        runtimeFor(1),
        registry,
      )
      expect(okWrite.status).toBe(StatusCodes.NO_CONTENT)
      expect(writeFileCalls).toBe(1)

      const fencedSpawn = await handleAgentRequest(
        delayedRequest(
          'http://container/_hermitbox/processes',
          'POST',
          JSON.stringify({ command: ['echo', 'fenced'] }),
          () => {
            currentGeneration = 2
          },
        ),
        runtimeFor(1),
        registry,
      )
      expect(fencedSpawn.status).toBe(StatusCodes.CONFLICT)
      expect(
        ((await fencedSpawn.json()) as { error: { code: string } }).error.code,
      ).toBe('generation_fenced')
      expect(spawnCalls).toBe(1)

      currentGeneration = 2
      const fencedWrite = await handleAgentRequest(
        delayedRequest(
          'http://container/_hermitbox/files/content?path=stale.txt',
          'PUT',
          'stale',
          () => {
            currentGeneration = 3
          },
        ),
        runtimeFor(2),
        registry,
      )
      expect(fencedWrite.status).toBe(StatusCodes.CONFLICT)
      expect(
        ((await fencedWrite.json()) as { error: { code: string } }).error.code,
      ).toBe('generation_fenced')
      expect(writeFileCalls).toBe(1)

      const fencedMkdir = await handleAgentRequest(
        delayedRequest(
          'http://container/_hermitbox/files/mkdir',
          'POST',
          JSON.stringify({ path: 'stale-dir' }),
          () => {
            currentGeneration = 4
          },
        ),
        runtimeFor(3),
        registry,
      )
      expect(fencedMkdir.status).toBe(StatusCodes.CONFLICT)
      expect(
        ((await fencedMkdir.json()) as { error: { code: string } }).error.code,
      ).toBe('generation_fenced')
      expect(mkdirCalls).toBe(0)

      const fencedSignal = await handleAgentRequest(
        delayedRequest(
          `http://container/_hermitbox/processes/${started.id}/signal`,
          'POST',
          JSON.stringify({ signal: 'TERM' }),
          () => {
            currentGeneration = 5
          },
        ),
        runtimeFor(4),
        registry,
      )
      expect(fencedSignal.status).toBe(StatusCodes.CONFLICT)
      expect(
        ((await fencedSignal.json()) as { error: { code: string } }).error.code,
      ).toBe('generation_fenced')
      expect(signalCalls).toBe(0)
    } finally {
      resolveProc?.()
    }
  })
})

describe('boot shell supervising the workload for sleep', () => {
  async function bootSupervised(workload: string) {
    const { base, dataDir } = await makeTempSandboxDirs()
    const markers: SleepMarkers = {
      requested: join(base, 'requested'),
      quiesced: join(base, 'quiesced'),
      child: join(base, 'child'),
      resume: join(base, 'resume'),
    }
    const entrypoint = buildBootEntrypoint(['sh', '-c', workload], {
      workdir: dataDir,
      supervise: markers,
    })
    expect(entrypoint).toBeDefined()
    const proc = Bun.spawn(entrypoint ?? [], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const deadline = Date.now() + 5 * SDK_DEFAULTS.secondMs
    while (Date.now() < deadline) {
      const pid = await readFile(markers.child, 'utf8').catch(() => '')
      if (pid.trim()) break
      await Bun.sleep(20)
    }
    // Lets the workload install its traps before a signal reaches it.
    await Bun.sleep(200)
    const stop = () => {
      Bun.spawnSync(['pkill', '-KILL', '-P', String(proc.pid)])
      proc.kill('SIGKILL')
    }
    return { proc, markers, dataDir, stop }
  }

  async function stillRunning(proc: { exited: Promise<number> }) {
    const settled = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(300).then(() => false),
    ])
    return !settled
  }

  test('holds the container after the workload flushes on SIGTERM', async () => {
    const { proc, markers, dataDir, stop } = await bootSupervised(
      'trap "echo flushed > out; exit 0" TERM; while :; do sleep 0.05; done',
    )
    try {
      const held = await quiesceSupervisedWorkload(
        createBunExecContainer(),
        async () => {
          proc.kill('SIGTERM')
        },
        5 * SDK_DEFAULTS.secondMs,
        markers,
      )
      expect(held).toBe(true)
      expect(await readFile(join(dataDir, 'out'), 'utf8')).toBe('flushed\n')
      expect(await stillRunning(proc)).toBe(true)
      // Whatever the held shell waits on ending must not end the container:
      // its disk is the only copy of /data until the archive is in R2.
      Bun.spawnSync(['pkill', '-TERM', '-P', String(proc.pid), 'sleep'])
      expect(await stillRunning(proc)).toBe(true)
    } finally {
      stop()
    }
  })

  test('kills a workload that ignores SIGTERM and still holds the container', async () => {
    const { proc, markers, stop } = await bootSupervised(
      'trap "" TERM; while :; do sleep 0.05; done',
    )
    try {
      const held = await quiesceSupervisedWorkload(
        createBunExecContainer(),
        async () => {
          proc.kill('SIGTERM')
        },
        300,
        markers,
      )
      expect(held).toBe(true)
      expect(await stillRunning(proc)).toBe(true)
    } finally {
      stop()
    }
  })

  test('keeps a held container through a retried sleep and resumes its workload on the same disk', async () => {
    const { proc, markers, dataDir, stop } = await bootSupervised(
      'echo run >> runs; trap "echo flushed >> out; exit 0" TERM; while :; do sleep 0.05; done',
    )
    const container = createBunExecContainer()
    const sleepOnce = () =>
      quiesceSupervisedWorkload(
        container,
        async () => {
          proc.kill('SIGTERM')
        },
        5 * SDK_DEFAULTS.secondMs,
        markers,
      )
    try {
      expect(await sleepOnce()).toBe(true)
      const firstChild = await readFile(markers.child, 'utf8')
      // The archive failed: a retried sleep finds the workload already
      // stopped, and the signal it sends leaves the hold in place.
      expect(await sleepOnce()).toBe(true)
      expect(await stillRunning(proc)).toBe(true)
      expect(await readFile(join(dataDir, 'out'), 'utf8')).toBe('flushed\n')

      await resumeHeldWorkload(container, markers)
      await expect(readFile(markers.quiesced)).rejects.toThrow()
      await expect(readFile(markers.requested)).rejects.toThrow()
      expect(await readFile(join(dataDir, 'runs'), 'utf8')).toBe('run\nrun\n')
      expect(await readFile(markers.child, 'utf8')).not.toBe(firstChild)
      expect(await stillRunning(proc)).toBe(true)

      await Bun.sleep(200)
      expect(await sleepOnce()).toBe(true)
      expect(await readFile(join(dataDir, 'out'), 'utf8')).toBe(
        'flushed\nflushed\n',
      )
    } finally {
      stop()
    }
  })

  test('leaves a container no sleep holds as it is on resume', async () => {
    const { proc, markers, dataDir, stop } = await bootSupervised(
      'echo run >> runs; while :; do sleep 0.05; done',
    )
    try {
      await resumeHeldWorkload(createBunExecContainer(), markers)
      await expect(readFile(markers.resume)).rejects.toThrow()
      expect(await readFile(join(dataDir, 'runs'), 'utf8')).toBe('run\n')
      expect(await stillRunning(proc)).toBe(true)
    } finally {
      stop()
    }
  })

  test('exits with the workload status when no sleep asked to hold it', async () => {
    const { proc, markers, stop } = await bootSupervised(
      'trap "exit 7" TERM; while :; do sleep 0.05; done',
    )
    try {
      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(7)
      await expect(readFile(markers.quiesced)).rejects.toThrow()
    } finally {
      stop()
    }
  })

  test('reports an unsupervised container without signalling it', async () => {
    const { base } = await makeTempSandboxDirs()
    let signalled = false
    const held = await quiesceSupervisedWorkload(
      createBunExecContainer(),
      async () => {
        signalled = true
      },
      300,
      {
        requested: join(base, 'requested'),
        quiesced: join(base, 'quiesced'),
        child: join(base, 'missing-child'),
        resume: join(base, 'resume'),
      },
    )
    expect(held).toBe(false)
    expect(signalled).toBe(false)
  })
})
