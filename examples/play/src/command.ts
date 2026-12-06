// SPDX-License-Identifier: Apache-2.0
/**
 * The `hermitbox` command inside each playground sandbox, and the entrypoint that installs it.
 * Typed in the sandbox's own shell, `hermitbox fork --isolation gvisor` prints a private
 * terminal escape (OSC 7701) carrying its arguments and returns. The page catches the escape,
 * runs the verb through the Worker, and prints its `[  OK  ]` lines with the API's timings in
 * place of the shell's next prompt, then asks for a new one. Nothing travels back into the
 * sandbox, so nothing the visitor types can be taken for an answer. The command reaches nothing
 * itself: the sandbox has no network, and the page holds no key.
 *
 * Not the SDK's keep-alive: that entrypoint is the SDK's, taken from its generated defaults and
 * run unchanged after the install.
 */

import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'

/** The terminal escape the page listens for: an OSC number no terminal standard assigns. */
export const OSC_VERB = 7701

/** The command, as the sandbox runs it. `hb` is a short name for it. */
export const COMMAND = `#!/bin/sh
# hermitbox: run a Hermitbox verb on this sandbox. The page around this terminal runs it.
[ $# -eq 0 ] && set -- help
printf '\\033]${OSC_VERB};%s\\007' "$*"
`

/** The entrypoint: install the command where the shell finds it, then the SDK's keep-alive. */
export function entrypoint(): string[] {
  const [shell, flag, keepAlive] = SDK_DEFAULTS.entrypoint
  const encoded = btoa(COMMAND)
  const install = [
    `echo ${encoded} | base64 -d > /usr/local/bin/hermitbox`,
    'chmod 755 /usr/local/bin/hermitbox',
    'ln -sf hermitbox /usr/local/bin/hb',
  ].join(' && ')
  return [shell, flag, `${install}; ${keepAlive}`]
}
