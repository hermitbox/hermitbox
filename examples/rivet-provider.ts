// SPDX-License-Identifier: AGPL-3.0-only
/** Runnable provider lifecycle without a model credential. An Actor persists the returned sandbox id. */
import { hermitboxProvider } from 'hermitbox/provider'

export const sandboxProvider = hermitboxProvider()

if (import.meta.main) {
  const actor = { actorId: crypto.randomUUID(), client: () => undefined }
  const id = await sandboxProvider.create(actor)
  try {
    const sandbox = await sandboxProvider.connect(actor, id)
    if (!sandbox) throw new Error('Sandbox disappeared')
    await sandbox.writeFile(`${sandbox.cwd}/hello.txt`, 'hello from hermitbox')
    const result = await sandbox.exec('cat hello.txt', {
      cwd: sandbox.cwd,
      onData: (chunk) => process.stdout.write(chunk),
    })
    if (result.exitCode !== 0 || result.stdout !== 'hello from hermitbox')
      throw new Error('Provider command failed')
    await sandboxProvider.suspend?.(actor, id)
    const awake = await sandboxProvider.connect(actor, id)
    if (!awake || !(await awake.exists(`${awake.cwd}/hello.txt`)))
      throw new Error('File did not survive sleep')
  } finally {
    await sandboxProvider.destroy?.(actor, id)
  }
}
