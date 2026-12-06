// SPDX-License-Identifier: Apache-2.0
/**
 * The `hermitbox` command inside each playground sandbox, and how it gets there. Typed in the
 * sandbox's shell, `hermitbox fork --isolation gvisor` prints a private terminal escape (OSC
 * 7701) carrying its arguments and returns. The page catches the escape, runs the verb through
 * the Worker, and prints its `[  OK  ]` lines with the API's timings in place of the shell's next
 * prompt. Nothing travels back into the sandbox, and the sandbox, with no network, reaches
 * nothing itself.
 *
 * The command is a shell function, not a file on `PATH`: a sandbox runs as an ordinary user who
 * can't write to `/usr/local/bin`. The entrypoint writes the functions to `SHELL_FILE` under
 * `/tmp`, which every user may write, on every start (so a restart or a fork has them too), and
 * the make request sets `ENV` to that file, which a POSIX shell reads when it starts
 * interactively, as the terminal's shell does. Not the SDK's keep-alive: that runs unchanged
 * after the install.
 */

import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'

/** The terminal escape the page listens for: an OSC number no terminal standard assigns. */
export const OSC_VERB = 7701

/** Where the entrypoint writes the functions, and what `ENV` names. */
export const SHELL_FILE = '/tmp/.hermitbox.sh'

/** The functions, as an interactive shell reads them. `hb` is a short name for `hermitbox`. */
export const FUNCTIONS = `# hermitbox: run a Hermitbox verb on this sandbox. The page around this terminal runs it.
hermitbox() { [ $# -eq 0 ] && set -- help; printf '\\033]${OSC_VERB};%s\\007' "$*"; }
hb() { hermitbox "$@"; }
`

/** The entrypoint: write the functions, then the SDK's keep-alive whether or not that worked. */
export function entrypoint(): string[] {
  const [shell, flag, keepAlive] = SDK_DEFAULTS.entrypoint
  const install = `echo ${btoa(FUNCTIONS)} | base64 -d > ${SHELL_FILE}`
  return [shell, flag, `${install}; ${keepAlive}`]
}

/** The make request's environment: the file an interactive shell reads at start. */
export function environment(): Record<string, string> {
  return { ENV: SHELL_FILE }
}
