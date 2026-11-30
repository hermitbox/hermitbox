// SPDX-License-Identifier: AGPL-3.0-only
/** A stale or substituted PID record cannot stop an unrelated real child. Distribution and
 * service-manager acceptance exercises the successfully authenticated supervisor separately. */
import { expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { createPrivateFile } from '../../deploy/image-state.ts'
import { processStart } from '../../deploy/supervisor-process.ts'
import {
  backgroundLog,
  launchBackground,
  stopLocal,
} from '../src/up-local-process.ts'
import {
  type LocalInstallation,
  readInstallation,
  writeInstallation,
} from '../src/up-local-record.ts'
import { userPaths } from '../src/up-paths.ts'

const { mkdirSync, mkdtempSync, rmSync } = fs

function record(home: string): LocalInstallation {
  const paths = userPaths({}, home)
  return {
    version: HERMITBOX_VERSION,
    digest: 'a'.repeat(64),
    bundle: join(paths.data, 'releases/fixture'),
    preset: 'user',
    tier: 'process',
    runtime: 'process',
    apiUrl: 'http://127.0.0.1:8080',
    clientConfig: paths.client,
    paths,
    userUnit: false,
    enabledLinger: false,
  }
}
test('process start accepts a vanished process and propagates other stat read errors', () => {
  const read = spyOn(fs, 'readFileSync')
  try {
    for (const code of ['EACCES', 'EIO']) {
      const error = Object.assign(new Error(code), { code })
      read.mockImplementationOnce(() => {
        throw error
      })
      expect(() => processStart(process.pid)).toThrow(error)
    }
    read.mockImplementationOnce(() => {
      throw Object.assign(new Error('No such process'), { code: 'ESRCH' })
    })
    expect(processStart(process.pid)).toBeUndefined()
  } finally {
    read.mockRestore()
  }
})

test('stale start time and foreign argv leave a real unrelated process alive', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-pid-'))
  const installation = record(home)
  mkdirSync(installation.paths.runtime, { recursive: true, mode: 0o700 })
  const child = Bun.spawn(['/bin/sleep', String(MINUTE_MS / SECOND_MS)], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    const start = processStart(child.pid)
    expect(start).toBeDefined()
    const identity = {
      pid: child.pid,
      start: `${start}-stale`,
      bundle: installation.bundle,
      state: installation.paths.state,
      ready: true,
    }
    const path = join(installation.paths.runtime, 'supervisor.json')
    createPrivateFile(path, JSON.stringify(identity))
    await stopLocal(installation)
    expect(child.exitCode).toBeNull()
    process.kill(child.pid, 0)
    createPrivateFile(path, JSON.stringify({ ...identity, start }), true)
    await expect(stopLocal(installation)).rejects.toThrow('identity differs')
    expect(child.exitCode).toBeNull()
    process.kill(child.pid, 0)
  } finally {
    child.kill('SIGKILL')
    await child.exited
    rmSync(home, { recursive: true, force: true })
  }
})

test('stop waits for the signalled supervisor to exit after its command line changes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-pid-'))
  const installation = record(home)
  mkdirSync(installation.paths.runtime, { recursive: true, mode: 0o700 })
  const child = Bun.spawn(
    [
      'sh',
      '-c',
      `trap 'exec sh -c "$DRAIN"' TERM; echo ready; read -r finish`,
      join(installation.bundle, 'bin/hermitbox-image.real'),
    ],
    {
      env: { ...process.env, DRAIN: 'echo draining; read -r finish' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      timeout: 3 * SECOND_MS,
      killSignal: 'SIGKILL',
    },
  )
  try {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    expect(decoder.decode((await reader.read()).value).trim()).toBe('ready')
    const start = processStart(child.pid)
    expect(start).toBeDefined()
    createPrivateFile(
      join(installation.paths.runtime, 'supervisor.json'),
      JSON.stringify({
        pid: child.pid,
        start,
        bundle: installation.bundle,
        state: installation.paths.state,
        ready: true,
      }),
    )
    const stopping = stopLocal(installation).then(
      () => 'stopped',
      (error: Error) => error.message,
    )
    expect(decoder.decode((await reader.read()).value).trim()).toBe('draining')
    expect(processStart(child.pid)).toBe(start)
    expect(
      await Promise.race([
        stopping,
        Bun.sleep(SECOND_MS / 2).then(() => 'waiting'),
      ]),
    ).toBe('waiting')
    child.stdin.write('finish\n')
    child.stdin.end()
    expect(await stopping).toBe('stopped')
    expect(await child.exited).toBe(0)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
    rmSync(home, { recursive: true, force: true })
  }
})

test('an installation record cannot redirect its client credential outside the managed paths', () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-record-'))
  const installation = record(home)
  mkdirSync(installation.paths.config, { recursive: true, mode: 0o700 })
  try {
    writeInstallation(installation)
    expect(readInstallation(installation.paths)).toEqual(installation)
    for (const engineSocket of [
      'relative.sock',
      'tcp://127.0.0.1:1234',
      '/tmp/line\nsock',
      '/tmp/zero\0sock',
    ]) {
      writeInstallation({ ...installation, engineSocket })
      expect(() => readInstallation(installation.paths)).toThrow(
        'Invalid managed installation',
      )
    }
    writeInstallation({
      ...installation,
      clientConfig: join(tmpdir(), 'foreign-hermitbox-credential'),
    })
    expect(() => readInstallation(installation.paths)).toThrow(
      'Invalid managed installation',
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a clean service process restores the selected engine from its private installation record', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-engine-record-'))
  const socket = join(home, 'engine.sock')
  const installation = { ...record(home), engineSocket: socket }
  mkdirSync(installation.paths.config, { recursive: true, mode: 0o700 })
  const server = createServer((peer) => peer.end('selected-engine'))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  try {
    writeInstallation(installation)
    const script = [
      'const {readInstallation}=await import(process.env.RECORD_MODULE);',
      'const {localEnvironment}=await import(process.env.PROCESS_MODULE);',
      'const record=readInstallation(JSON.parse(process.env.RECORD_PATHS));',
      'const environment=localEnvironment(record);',
      'const {connect}=await import("node:net");',
      'const socket=new URL(environment.DOCKER_HOST).pathname;',
      'if(environment.HERMITBOX_LOCAL_ENGINE_SOCKET!==socket)throw new Error("Engine configuration differs");',
      'await new Promise((resolve,reject)=>{',
      'const peer=connect(socket); peer.on("data",data=>process.stdout.write(data));',
      'peer.on("end",resolve);peer.on("error",reject); });',
    ].join('\n')
    const child = Bun.spawn([process.execPath, '-e', script], {
      env: {
        RECORD_MODULE: new URL('../src/up-local-record.ts', import.meta.url)
          .href,
        PROCESS_MODULE: new URL('../src/up-local-process.ts', import.meta.url)
          .href,
        RECORD_PATHS: JSON.stringify(installation.paths),
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code, error).toBe(0)
    expect(output).toBe('selected-engine')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(home, { recursive: true, force: true })
  }
})

test('a background supervisor runs in a session of its own and outlives its launcher', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-background-'))
  const installation = record(home)
  try {
    for (const path of [
      installation.paths.config,
      installation.paths.runtime,
      join(installation.bundle, 'bin'),
    ])
      mkdirSync(path, { recursive: true, mode: 0o700 })
    // The bundle's flock is the first program the supervisor command runs.
    fs.writeFileSync(
      join(installation.bundle, 'bin/flock'),
      `#!/bin/sh\necho started\nexec sleep ${MINUTE_MS / SECOND_MS}\n`,
      { mode: 0o700 },
    )
    const child = launchBackground(installation)
    const pid = child.pid as number
    try {
      const deadline = performance.now() + 5 * SECOND_MS
      while (
        !fs
          .readFileSync(backgroundLog(installation), 'utf8')
          .includes('started')
      ) {
        expect(performance.now()).toBeLessThan(deadline)
        await Bun.sleep(10)
      }
      // proc_pid_stat(5): the session ID is the sixth field, after the parenthesised name.
      const session = (id: number | string) =>
        fs
          .readFileSync(`/proc/${id}/stat`, 'utf8')
          .split(') ')[1]
          ?.split(' ')[3]
      expect(session(pid)).toBe(String(pid))
      expect(session('self')).not.toBe(String(pid))
      expect(fs.statSync(backgroundLog(installation)).mode & 0o777).toBe(0o600)
    } finally {
      process.kill(pid, 'SIGKILL')
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
