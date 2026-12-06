/**
 * `hbx`, the one program in the guest that the Durable Object answers itself.
 *
 * unkernel links a host command into the guest's PATH: running `hbx stats`
 * in the shell calls this code in the object, and what it returns is the
 * program's output. So the machine can ask what it runs on, and tell it to
 * sleep, with an ordinary command. It reports and schedules; it never runs
 * guest code or touches storage itself.
 */
import type { HostCommand } from 'unkernel/web'

/** What the object knows about its machine, read when a command runs. */
export interface Facts {
  name: string
  createdAt: number
  expiresAt: number
  awakeUsedMs: number
  awakeMs: number
  memoryMiB: number
  diskBytes: number
  diskQuota: number
  snapshotBytes: number
  wakes: number
  evictedWakes: number
  /** Keystroke to shell on the last wake, as the page measured it. */
  lastWakeMs: number
  lastWakeHow: string
}

const SOURCE = 'https://github.com/hermitbox/hermitbox/tree/main/examples/box'
const DIM = '\x1b[90m'
const OFF = '\x1b[0m'

function mib(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MiB`
}

/** "6m 2s", "41s". */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 60)}m`
}

function rows(pairs: [string, string][]): string {
  return `${pairs.map(([k, v]) => `${DIM}${k.padEnd(11)}${OFF} ${v}`).join('\n')}\n`
}

const HELP = `hbx: verbs for this machine, answered by the Durable Object it lives in

  hbx sleep    snapshot memory into SQLite and stop the kernel, now
  hbx stats    what this machine uses, and how its last wake went
  hbx about    what runs here, licences, source

It also sleeps by itself 20 s after your last key. Any key wakes it.
Close the tab and open the page again: same machine, until it is deleted.
`

/** The `hbx` command. `sleep` is called once the command has exited. */
export function hbx(facts: () => Facts, sleep: () => void): HostCommand {
  return async (ctx) => {
    const verb = ctx.args[0] ?? 'help'
    const now = Date.now()
    if (verb === 'help' || verb === '-h' || verb === '--help') return HELP
    if (verb === 'sleep') {
      // After the command exits, so the snapshot holds no half-run hbx.
      setTimeout(sleep, 250)
      return `sleeping: memory goes into SQLite, then the kernel stops. Any key wakes it.\n`
    }
    if (verb === 'stats') {
      const f = facts()
      const last =
        f.lastWakeMs > 0
          ? `${f.lastWakeMs} ms from key to shell, ${f.lastWakeHow}`
          : 'none yet (this is the first boot)'
      return rows([
        [
          'machine',
          `${f.name}, a Durable Object, made ${span(now - f.createdAt)} ago, deleted in ${span(f.expiresAt - now)}`,
        ],
        [
          'kernel',
          `Linux 7.3.4 (unkernel), 1 cpu, ${f.memoryMiB} MiB, no network`,
        ],
        [
          'awake',
          `${span(f.awakeUsedMs)} of ${span(f.awakeMs)} used; sleep doesn't count`,
        ],
        [
          'wakes',
          `${f.wakes}, ${f.evictedWakes} of them after the object had left memory`,
        ],
        ['last wake', last],
        [
          'snapshot',
          f.snapshotBytes
            ? `${mib(f.snapshotBytes)} in SQLite, 1 MiB rows, zero pages skipped`
            : 'none yet',
        ],
        [
          'disk',
          `${mib(f.diskBytes)} of ${mib(f.diskQuota)} in SQLite, 4 KiB rows, on /data`,
        ],
      ])
    }
    if (verb === 'about') {
      return [
        'box.hermitbox.dev, a Hermitbox example.',
        'Linux here is unkernel 0.3.0, unmodified: Linux 7.3.4 compiled to WebAssembly',
        '(GPL-2.0-only) with its SDK (MIT), running inside one Cloudflare Durable Object.',
        "The disk and the sleeping memory are rows in that object's SQLite database.",
        'Terminal: xterm.js (MIT).',
        '',
        `source   ${SOURCE}`,
        `agents   "Read ${SOURCE} and run it on my Cloudflare account."`,
        '',
      ].join('\n')
    }
    const err = ctx.stderr.getWriter()
    await err.write(`hbx: no verb "${verb}". Try hbx help.\n`)
    err.releaseLock()
    return 2
  }
}
