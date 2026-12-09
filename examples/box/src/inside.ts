// SPDX-License-Identifier: Apache-2.0
/**
 * What runs inside a visitor's computer, and how it gets there: the entrypoint, the shell the
 * terminal opens, the `hermitbox` command typed in it, and the files a served port keeps.
 *
 * The computer is a container sandbox on the server preset, running as an ordinary user on a
 * read-only root, so everything of the visitor's lives in the data directory, which sleep keeps:
 * `HOME` is `/data/home`, and pip and npm install there. The entrypoint runs on every boot (a
 * wake from sleep, or a request to a served URL that woke it), writes the shell's files under
 * `/tmp`, starts each saved server again and then runs the SDK's keep-alive.
 *
 * `hermitbox serve PORT COMMAND` in the shell prints a private terminal escape (OSC 7701) with the
 * working directory and its arguments, base64 encoded, and returns. The page catches the escape
 * and asks the Worker, which saves the command, starts it through Hermitbox's SDK and gives the
 * port a URL (`process.expose`). Nothing travels back into the computer by any other road, and the
 * computer reaches only package registries itself.
 *
 * Not for the Worker's side of a verb (`serve.ts`) or the page's (`public/box.js`).
 */

import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'

/** The image a computer runs: Debian 12 with Node.js 24, Python 3, Git, curl and a C compiler,
 * pinned by digest. The server preset's default image allowlist admits it (its `node:` prefix). */
export const DEFAULT_IMAGE =
  'node:24-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc'

/** The terminal escape the page listens for: an OSC number no terminal standard assigns. */
export const OSC_VERB = 7701

/** The data directory, which sleep, wake and a request to a served URL all keep. */
export const DATA = '/data'
export const HOME = `${DATA}/home`
/** One file per served port, holding its working directory and command. */
export const SERVES = `${DATA}/.box/serve`
/** One log per served port: what its command printed. */
export const LOGS = `${DATA}/.box/logs`
/** What a boot makes again: the shell's files and each server's process group. */
export const RUN = '/tmp/.box'

/** The runner: starts the saved server for one port in a session of its own, so stopping it
 * stops everything it started, and records that session's id. */
export const RUNNER = `${RUN}/run`
const RUNNER_TEXT = `p=$1
echo $$ > ${RUN}/$p.pid
exec sh ${SERVES}/$p >> ${LOGS}/$p.log 2>&1
`

/** The file `ENV` names, which the terminal's POSIX shell reads when it starts interactively: it
 * moves to the home folder and hands over to bash with the box's own startup file. */
export const PROFILE = `${RUN}/profile`
const PROFILE_TEXT = `case $- in *i*)
  cd "$HOME" 2>/dev/null
  command -v bash >/dev/null 2>&1 && exec bash --rcfile ${RUN}/bashrc -i
;; esac
`

/** bash's startup file: the visitor's own `~/.bashrc` first, then the prompt, the `hermitbox`
 * command (`hb` for short) and a `pip` that installs pip itself the first time, since the image
 * has Python but not pip. */
const BASHRC_TEXT = `[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"
PS1='\\[\\e[32m\\]you@box\\[\\e[0m\\]:\\[\\e[34m\\]\\w\\[\\e[0m\\]\\$ '
hermitbox() {
  [ $# -eq 0 ] && set -- help
  printf '\\033]${OSC_VERB};%s\\007' "$(printf '%s\\037' "$PWD" "$@" | base64 -w0)"
}
hb() { hermitbox "$@"; }
pip() {
  python3 -m pip --version >/dev/null 2>&1 || {
    echo 'pip: installing pip first (once)' >&2
    curl -fsSL https://bootstrap.pypa.io/get-pip.py | python3 - --user --quiet || return
  }
  python3 -m pip "$@"
}
pip3() { pip "$@"; }
`

/** The hosts the computer may reach: package registries and Git hosting, nothing else. */
export const REGISTRIES = [
  'pypi.org',
  'files.pythonhosted.org',
  'bootstrap.pypa.io',
  'registry.npmjs.org',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'proxy.golang.org',
  'sum.golang.org',
  'index.crates.io',
  'static.crates.io',
]

/** A text written to a file by a shell line, without quoting trouble. */
function writes(path: string, text: string) {
  return `echo ${btoa(text)} | base64 -d > ${path}`
}

/** The entrypoint: make the folders, write the shell's files, start every saved server in the
 * background, then the SDK's keep-alive whether or not a server started. */
export function entrypoint(): string[] {
  const [shell, flag, keepAlive] = SDK_DEFAULTS.entrypoint
  const boot = [
    `mkdir -p ${HOME} ${SERVES} ${LOGS} ${RUN}`,
    writes(RUNNER, RUNNER_TEXT),
    writes(PROFILE, PROFILE_TEXT),
    writes(`${RUN}/bashrc`, BASHRC_TEXT),
    `for f in ${SERVES}/*; do [ -f "$f" ] && (cd ${HOME} && setsid sh ${RUNNER} "\${f##*/}" >/dev/null 2>&1 &); done`,
  ].join('; ')
  return [shell, flag, `${boot}; ${keepAlive}`]
}

/** The environment every process in the computer gets. */
export function environment(): Record<string, string> {
  return {
    HOME,
    ENV: PROFILE,
    PATH: `${HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    NPM_CONFIG_PREFIX: `${HOME}/.local`,
    PIP_BREAK_SYSTEM_PACKAGES: '1',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
  }
}

/** A word as a POSIX shell reads it, in single quotes. */
export function quoted(word: string) {
  return `'${word.replaceAll("'", `'\\''`)}'`
}

/** The saved file for a served port: its working directory, then its command as typed. */
export function serveFile(cwd: string, command: string) {
  return `cd ${quoted(cwd)} || exit 1\n${command}\n`
}

/** The command that starts one port's saved server and waits on it, so `process.expose` sees it
 * exit if it fails. A server already running on that port is stopped first. */
export function startCommand(port: number) {
  return `${stopLine(port)}; exec setsid -w sh ${RUNNER} ${port}`
}

/** Stops one port's server, every process it started with it: TERM to its process group, KILL
 * after two seconds, and an exit of 1 if the group is still there. Written for dash, the image's
 * `sh`, whose `kill` takes no `--`. */
export function stopLine(port: number) {
  const group = '-"$pid"'
  return [
    `pid=$(cat ${RUN}/${port}.pid 2>/dev/null)`,
    `if [ -n "$pid" ]; then kill -TERM ${group} 2>/dev/null; i=0; while kill -0 ${group} 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i + 1)); done; kill -KILL ${group} 2>/dev/null; sleep 0.1; ! kill -0 ${group} 2>/dev/null || exit 1; fi`,
    `rm -f ${RUN}/${port}.pid`,
  ].join('; ')
}

/** Stops one port's server and forgets its command and log. */
export function forgetCommand(port: number) {
  return `${stopLine(port)}; rm -f ${SERVES}/${port} ${LOGS}/${port}.log`
}

/** The last lines a server printed, for a start that failed. */
export function logTail(port: number) {
  return `tail -n 8 ${LOGS}/${port}.log 2>/dev/null`
}
