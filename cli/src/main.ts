// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** The hermitbox binary: operator commands and public sandbox workflows. */
// First: the compiled binary can start @peculiar/x509 before control/src/ca.ts loads its polyfill.
import '../../control/src/reflect-polyfill.ts'
import { HermitboxError } from 'hermitbox'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { bootstrapInstall } from './bootstrap-install.ts'
import { logo, paint, styleFor } from './brand.ts'
import { type CONFIG_VERBS, readClientConfig } from './client-config.ts'
import { refuseUnknownFlags } from './command-flags.ts'
import { containerAction, doctor } from './doctor.ts'
import { down } from './down.ts'
import { helpFor } from './help.ts'
import { key } from './key.ts'
import { node } from './node.ts'
import { interruptProgress } from './progress.ts'
import { project } from './project.ts'
import { run, sandbox } from './sandbox.ts'
import { tableLines } from './table.ts'
import { up } from './up.ts'
import { upgrade } from './upgrade.ts'

if (process.argv[2] === '--version') {
  // A terminal gets the logo above the line; the line itself never changes.
  for (const line of logo(styleFor(process.stdout))) console.log(line)
  console.log(`hermitbox ${HERMITBOX_VERSION}`)
  process.exit(0)
}
/** What a command's list holds, for the table's count. */
const LIST_NOUNS: Record<string, string> = {
  sandbox: 'sandboxes',
  node: 'nodes',
  key: 'keys',
  project: 'projects',
  db: 'databases',
}
const help = helpFor(process.argv.slice(2), styleFor(process.stdout))
if (help !== undefined) {
  console.log(help)
  process.exit(0)
}
const [group, ...args] = process.argv.slice(2)
try {
  await refuseUnknownFlags(group ?? '', args)
  const result =
    group === 'bootstrap-install'
      ? bootstrapInstall(args)
      : group === 'config'
        ? (() => {
            if (args[0] !== ('key' satisfies (typeof CONFIG_VERBS)[number]))
              throw new Error('Usage: hermitbox config key')
            const saved = readClientConfig()
            if (!saved) throw new Error('No CLI credentials; run hermitbox up')
            console.log(saved.key)
          })()
        : group === 'doctor'
          ? await doctor(args)
          : group === 'webhook'
            ? await (await import('./webhook.ts')).webhook(args)
            : group === 'example' || group === 'examples'
              ? (await import('./example.ts')).example(args)
              : group === 'templates'
                ? await (await import('./template.ts')).template(['ls'])
                : group === 'template'
                  ? await (await import('./template.ts')).template(args)
                  : group === 'mcp'
                    ? await (await import('./mcp.ts')).mcp(args)
                    : group === 'up'
                      ? await up(args)
                      : group === 'down'
                        ? await down(args)
                        : group === 'deploy'
                          ? await (
                              await import('./deploy-cloudflare.ts')
                            ).deploy(args)
                          : group === 'upgrade'
                            ? await upgrade(args)
                            : group === 'node'
                              ? await node(args)
                              : group === 'key'
                                ? await key(args)
                                : group === 'project'
                                  ? await project(args)
                                  : group === 'sandbox'
                                    ? await sandbox(args, { containerAction })
                                    : group === 'run'
                                      ? await run(args)
                                      : group === 'db'
                                        ? await (await import('./db.ts')).db(
                                            args,
                                          )
                                        : group === 'create' ||
                                            group === 'connect' ||
                                            group === 'fork'
                                          ? await (
                                              await import('./create-agent.ts')
                                            ).agentCommand(group, args)
                                          : (() => {
                                              throw new Error(
                                                `Unknown command: ${group}. Run 'hermitbox --help' for the commands.`,
                                              )
                                            })()
  if (result !== undefined) {
    // A list reads as a table at a terminal; anywhere else it stays the JSON scripts parse.
    const style = styleFor(process.stdout)
    const table = style.live
      ? tableLines(result, style, LIST_NOUNS[group ?? ''])
      : undefined
    console.log(table ? table.join('\n') : JSON.stringify(result, null, 2))
  }
} catch (error) {
  interruptProgress()
  const message = error instanceof Error ? error.message : 'Command failed'
  const style = styleFor(process.stderr)
  // A person reads the failure in the error colour; a log keeps the message as it was.
  if (style.live)
    process.stderr.write(`  ${paint(style, 'error', `✗ ${message}`)}\n`)
  else console.error(message)
  if (
    error instanceof Error &&
    'traceId' in error &&
    typeof error.traceId === 'string'
  )
    console.error(`Trace ID: ${error.traceId}`)
  if (error instanceof HermitboxError && error.details !== undefined)
    console.error(JSON.stringify(error.details))
  process.exitCode = 1
}
