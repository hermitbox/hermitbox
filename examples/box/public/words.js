// SPDX-License-Identifier: Apache-2.0
/** How the page writes times and reads a typed verb. A module of its own, so the tests run the
 * same code the page does. */

/** A duration the way a person reads a wait: milliseconds under a second, then seconds. */
export function took(ms) {
  return ms < 1000
    ? `${Math.max(1, Math.round(ms))} ms`
    : `${(ms / 1000).toFixed(2)} s`
}

/** A longer span in words: seconds, minutes, hours and minutes, or days. */
export function agoText(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const rest = minutes % 60
    return rest ? `${hours} h ${rest} min` : `${hours} h`
  }
  const days = Math.round(hours / 24)
  return days === 1 ? 'a day' : `${days} days`
}

/** The escape's text: base64 of the working directory and each argument, each ended by the unit
 * separator (0x1f), as the `hermitbox` shell function prints it. */
export function splitVerb(data) {
  let text = ''
  try {
    const bytes = Uint8Array.from(atob(data.trim()), (char) =>
      char.charCodeAt(0),
    )
    text = new TextDecoder().decode(bytes)
  } catch {
    return { cwd: '', name: 'help', args: [] }
  }
  const words = text.split('\x1f')
  if (words.at(-1) === '') words.pop()
  const [cwd = '', name = 'help', ...args] = words
  return { cwd, name, args }
}

/** A word as a POSIX shell reads it: as it is when it holds nothing the shell would change, else
 * in single quotes. */
export function shellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", `'\\''`)}'`
}

/** The command `hermitbox serve PORT …` saves: one argument is a shell line as written (`'npm i
 * && npm start'`), several are a command and its arguments, each kept whole. */
export function commandLine(args) {
  return args.length === 1 ? args[0] : args.map(shellWord).join(' ')
}
