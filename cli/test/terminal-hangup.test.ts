// SPDX-License-Identifier: AGPL-3.0-only
/** Disconnecting the local terminal preserves a reconnectable remote process and the caller's tty. */
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

test('SIGHUP restores the interactive terminal and keeps its signal exit status', async () => {
  const attached = Promise.withResolvers<void>()
  let output = ''
  const tty = new Bun.Terminal({
    data(_, data) {
      output += new TextDecoder().decode(data)
      if (output.includes('attached')) attached.resolve()
    },
  })
  const before = [tty.inputFlags, tty.outputFlags, tty.localFlags]
  const module = fileURLToPath(
    new URL('../src/sandbox-data.ts', import.meta.url),
  )
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { terminal } = await import(process.argv[1])
       await terminal({ terminal: async () => ({
         async *events() {
           yield { type: 'output', stream: 'stdout', bytes: btoa('attached') }
           await new Promise(() => {})
         },
         close() {}
       }) })`,
      module,
    ],
    { terminal: tty },
  )
  try {
    await Promise.race([
      attached.promise,
      child.exited.then(() => {
        throw new Error('Terminal exited before attaching')
      }),
    ])
    expect(tty.localFlags).not.toBe(before[2])
    child.kill('SIGHUP')
    await child.exited
    expect(child.signalCode).toBe('SIGHUP')
    expect([tty.inputFlags, tty.outputFlags, tty.localFlags]).toEqual(before)
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await child.exited
    tty.close()
  }
})
