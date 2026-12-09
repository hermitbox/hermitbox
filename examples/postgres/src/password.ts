// SPDX-License-Identifier: AGPL-3.0-only
/** A new database's password, drawn in the Worker and given to the sandbox
 * as a sealed secret. */

/** The letters a password is drawn from: what `start.sh` takes. */
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const LENGTH = 24

/** 24 letters and digits, about 142 bits, with no character a URL or a
 * shell would need escaped. Bytes from 248 up are dropped, so every letter
 * is as likely (248 is the largest multiple of 62 under 256). */
export function password(): string {
  const out: string[] = []
  while (out.length < LENGTH)
    for (const byte of crypto.getRandomValues(new Uint8Array(32)))
      if (byte < 248 && out.length < LENGTH)
        out.push(LETTERS[byte % LETTERS.length] as string)
  return out.join('')
}
