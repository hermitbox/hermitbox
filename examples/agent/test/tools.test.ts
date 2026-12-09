/** Tests of the agent's tools: the shell command, the server script that
 * survives a wake, and what the model and the page are told. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HermitboxError, type Sandbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { DATA, dataBytes, SERVICES, WRITABLE } from '../src/computer.ts'
import { limits } from '../src/limits.ts'
import {
  agentTools,
  clip,
  FIND_PAGE,
  quoted,
  serviceScript,
  shellCommand,
  type Watch,
} from '../src/tools.ts'

const URL = 'https://host.example/sandboxes/s/ports/8000'

/** A sandbox that answers the calls the tools make, and keeps them. */
function fakeBox(answers: { expose?: () => Promise<string>; stdout?: string }) {
  const calls: unknown[][] = []
  const box = {
    async run(argv: string[], options?: unknown) {
      calls.push(['run', argv, options])
      return {
        code: 0,
        stdout: answers.stdout ?? '',
        stderr: '',
        timedOut: false,
      }
    },
    async write(path: string, text: string) {
      calls.push(['write', path, text])
    },
    async spawn(argv: string[]) {
      calls.push(['spawn', argv])
      return {
        expose: answers.expose ?? (async () => URL),
      }
    },
  }
  return { box: box as unknown as Sandbox, calls }
}

function watching() {
  const heard: unknown[][] = []
  const watch: Watch = {
    called: (...args) => heard.push(['called', ...args]),
    returned: (...args) => heard.push(['returned', ...args]),
    served: (...args) => heard.push(['served', ...args]),
  }
  return { watch, heard }
}

async function call(box: Sandbox, watch: Watch, name: string, input: object) {
  const execute = agentTools(box, watch)[name]?.execute as (
    input: object,
    options: { toolCallId: string },
  ) => Promise<unknown>
  return execute(input, { toolCallId: 'call-1' })
}

test('the agent gets the SDK file tools and its own shell and serve', () => {
  const { box } = fakeBox({})
  expect(Object.keys(agentTools(box, watching().watch)).sort()).toEqual([
    'sandbox_list_files',
    'sandbox_read',
    'sandbox_serve',
    'sandbox_shell',
    'sandbox_write',
  ])
})

test('a shell command runs in /data with a ceiling on a file it writes', () => {
  const argv = shellCommand('ls')
  expect(argv.slice(0, 2)).toEqual(['sh', '-c'])
  expect(argv[2]).toContain(`ulimit -f ${Math.floor(limits.fileBytes / 1024)}`)
  expect(argv[2]).toContain(`cd ${DATA} || exit`)
  expect(argv.slice(3, 5)).toEqual(['shell', 'ls'])
})

/** `shellCommand`'s argv with `root` standing in for the agent's folders. */
function hereArgv(command: string, limitKib: number, root: string) {
  const [sh, flag, script, name, line, watcher] = shellCommand(
    command,
    limitKib,
  ) as string[]
  const here = (text: string) =>
    text
      .replaceAll(` ${WRITABLE.join(' ')};`, ` ${root};`)
      .replaceAll(DATA, root)
  return [sh, flag, here(script), name, line, here(watcher)] as string[]
}

/** Runs `shellCommand` here, on a folder of its own standing in for the
 * agent's writable ones, with a limit of `limitKib`. */
function runHere(command: string, limitKib: number) {
  const root = mkdtempSync(join(tmpdir(), 'agent-shell-'))
  const argv = hereArgv(command, limitKib, root)
  const started = Date.now()
  const run = Bun.spawnSync(argv)
  return {
    code: run.exitCode,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
    ms: Date.now() - started,
    root,
  }
}

test('a quick command answers at once, in its folder, with its exit', () => {
  const run = runHere('pwd; exit 3', 1000)
  expect(run.code).toBe(3)
  expect(run.stdout.trim()).toBe(run.root)
  expect(run.ms).toBeLessThan(900)
})

test('a command that fills the files past their limit is stopped', () => {
  const run = runHere('head -c 3000000 /dev/zero > big; sleep 20', 1000)
  expect(run.code).not.toBe(0)
  expect(run.stderr).toContain('Stopped')
  expect(run.ms).toBeLessThan(10_000)
})

/** A parent that, as Hermitbox's agent does, starts argv in a process group
 * of its own, kills the group after 1.5 s, and reaps it only once its
 * output closes; it prints the milliseconds from the kill to the close. */
const UNREAPING = `
import os, signal, sys, time
r, w = os.pipe()
pid = os.fork()
if pid == 0:
    os.setpgid(0, 0)
    os.dup2(w, 1)
    os.dup2(w, 2)
    os.execvp(sys.argv[1], sys.argv[1:])
os.close(w)
time.sleep(1.5)
os.killpg(pid, signal.SIGKILL)
killed = time.time()
while os.read(r, 65536):
    pass
print(int((time.time() - killed) * 1000))
os.waitpid(pid, 0)
`

test('a command outlives no kill of the shell that runs it', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-shell-'))
  const run = Bun.spawnSync(
    ['python3', '-c', UNREAPING, ...hereArgv('sleep 30', 1e9, root)],
    { timeout: 40_000 },
  )
  expect(run.exitCode).toBe(0)
  expect(Number(run.stdout.toString())).toBeLessThan(5000)
})

test.skipIf(process.getuid?.() === 0)(
  'files that cannot be counted stop the command too',
  () => {
    const run = runHere(
      'mkdir shut; touch shut/f; chmod 000 shut; sleep 20',
      1e9,
    )
    expect(run.stderr).toContain('Stopped')
    expect(run.ms).toBeLessThan(10_000)
  },
)

test('a count that fails or is missing is never small', async () => {
  const box = (answer: () => Promise<object>) =>
    ({ run: answer }) as unknown as Sandbox
  const ok = { code: 0, stdout: '5\n', stderr: '', timedOut: false }
  expect(await dataBytes(box(async () => ok))).toBe(5 * 1024)
  for (const answer of [
    async () => ({ ...ok, code: 1 }),
    async () => ({ ...ok, timedOut: true }),
    async () => ({ ...ok, stdout: '' }),
    async () => {
      throw new Error('gone')
    },
  ])
    expect(await dataBytes(box(answer))).toBe(Number.POSITIVE_INFINITY)
})

test('the scripts are valid shell', () => {
  const [, , script, , , watcher] = shellCommand('ls')
  for (const text of [script, watcher, serviceScript('ls', 8000)])
    expect(Bun.spawnSync(['sh', '-n', '-c', text as string]).exitCode).toBe(0)
})

test('long answers are cut for the model, and say how much', () => {
  const long = 'x'.repeat(limits.outputChars + 10)
  const cut = clip({ out: [long] }) as { out: string[] }
  expect(cut.out[0]).toStartWith('x'.repeat(limits.outputChars))
  expect(cut.out[0]).toEndWith('(10 more characters cut)')
  expect(clip(7)).toBe(7)
})

test('a shell word keeps quotes inside it', async () => {
  const { stdout } = Bun.spawnSync(['sh', '-c', `printf %s ${quoted("it's")}`])
  expect(stdout.toString()).toBe("it's")
})

test('serving again on a port stops the server started there before', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-serve-'))
  const script = (marker: string) =>
    serviceScript(`echo ${marker}; exec sleep 30`, 8000).replaceAll(DATA, root)
  Bun.spawnSync(['mkdir', '-p', `${root}/.agent/run`, `${root}/.agent/logs`])
  writeFileSync(join(root, 'first.sh'), script('first'))
  writeFileSync(join(root, 'second.sh'), script('second'))
  const first = Bun.spawn(['sh', join(root, 'first.sh')])
  const pidFile = join(root, '.agent/run/8000.pid')
  for (let i = 0; i < 100 && !Bun.file(pidFile).size; i++) await Bun.sleep(20)
  const firstGroup = readFileSync(pidFile, 'utf8').trim()
  const second = Bun.spawn(['sh', join(root, 'second.sh')])
  expect(await first.exited).not.toBe(0)
  for (let i = 0; i < 100; i++) {
    const group = readFileSync(pidFile, 'utf8').trim()
    const log = readFileSync(join(root, '.agent/logs/8000.log'), 'utf8')
    if (group && group !== firstGroup && log.includes('second')) break
    await Bun.sleep(20)
  }
  const secondGroup = readFileSync(pidFile, 'utf8').trim()
  expect(secondGroup).not.toBe(firstGroup)
  expect(readFileSync(join(root, '.agent/logs/8000.log'), 'utf8')).toBe(
    'first\nsecond\n',
  )
  process.kill(-Number(secondGroup))
  await second.exited
})

test('a served port is written down for the next wake and its URL reported', async () => {
  const { box, calls } = fakeBox({})
  const { watch, heard } = watching()
  const command = 'python3 -m http.server 8000 --directory site'
  const result = await call(box, watch, 'sandbox_serve', {
    command,
    port: 8000,
  })
  expect(result).toMatchObject({ url: URL, port: 8000 })
  expect(calls[0]).toEqual([
    'write',
    `${SERVICES.slice(DATA.length + 1)}/8000.sh`,
    serviceScript(command, 8000),
  ])
  expect(calls[1]).toEqual(['spawn', ['sh', `${SERVICES}/8000.sh`]])
  expect(calls[2]).toEqual([
    'run',
    ['python3', '-c', FIND_PAGE, '8000'],
    { timeout: limits.commandS },
  ])
  expect(heard).toContainEqual(['served', 8000, URL])
  expect(heard.at(-1)).toEqual([
    'returned',
    'call-1',
    'sandbox_serve',
    result,
    false,
  ])
})

test('a server that exits is not kept for the next wake, and its output is shown', async () => {
  const { box, calls } = fakeBox({
    expose: async () => {
      throw new HermitboxError(
        StatusCodes.CONFLICT,
        'process_exited',
        'Process exited before it became ready',
      )
    },
    stdout: 'No module named flask',
  })
  const { watch, heard } = watching()
  const result = (await call(box, watch, 'sandbox_serve', {
    command: 'python3 app.py',
    port: 8000,
  })) as { error: string }
  expect(result.error).toContain('exited before it answered')
  expect(result.error).toContain('No module named flask')
  expect(calls).toContainEqual([
    'run',
    ['rm', '-f', `${SERVICES}/8000.sh`],
    undefined,
  ])
  expect(heard.some((h) => h[0] === 'served')).toBe(false)
  expect(heard.at(-1)?.[4]).toBe(true)
})

test('a shell answer is cut and its call reported', async () => {
  const { box, calls } = fakeBox({
    stdout: 'y'.repeat(limits.outputChars * 2),
  })
  const { watch, heard } = watching()
  const result = (await call(box, watch, 'sandbox_shell', {
    command: 'yes',
  })) as { stdout: string; code: number }
  expect(result.code).toBe(0)
  expect(result.stdout.length).toBeLessThan(limits.outputChars + 100)
  expect(calls[0]).toEqual([
    'run',
    shellCommand('yes'),
    { timeout: limits.commandS },
  ])
  expect(heard[0]).toEqual([
    'called',
    'call-1',
    'sandbox_shell',
    { command: 'yes' },
  ])
})

test('a served folder gives the URL of its page, not of its listing', async () => {
  const { box } = fakeBox({ stdout: 'site/\n' })
  const { watch, heard } = watching()
  const result = await call(box, watch, 'sandbox_serve', {
    command: 'python3 -m http.server 8000',
    port: 8000,
  })
  expect(result).toMatchObject({ url: `${URL}/site/` })
  expect(heard).toContainEqual(['served', 8000, `${URL}/site/`])
})

test('the page finder walks a real file server to the folder with the page', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-page-'))
  Bun.spawnSync(['mkdir', '-p', `${root}/.agent`, `${root}/site`])
  writeFileSync(join(root, 'site/index.html'), '<h1>hi</h1>')
  const port = 20000 + Math.floor(Math.random() * 20000)
  const server = Bun.spawn(
    ['python3', '-m', 'http.server', String(port), '--bind', '127.0.0.1'],
    { cwd: root, stdout: 'ignore', stderr: 'ignore' },
  )
  try {
    let found = ''
    for (let i = 0; i < 50 && !found; i++) {
      await Bun.sleep(100)
      found = Bun.spawnSync(['python3', '-c', FIND_PAGE, String(port)])
        .stdout.toString()
        .trim()
    }
    expect(found).toBe('site/')
  } finally {
    server.kill()
  }
})
