// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox screenshot [<sandbox-id>] <url>`: a web page as a sandbox's browser renders
 * it, written to stdout as a PNG. Without an ID it uses a new sandbox, deleted after, as
 * `sandbox python` does. Not for keeping a browser open: `sandbox browser` prints its CDP URL. */
import type { BrowserEngine, Hermitbox } from 'hermitbox'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'

const usage =
  'Usage: hermitbox sandbox screenshot [<sandbox-id>] <url> [--engine chromium|kitesurf] > page.png'

/** The ID and the address, from `[<sandbox-id>] <url> [--engine <name>]`. */
export function screenshotArgs(args: string[]) {
  const at = args.indexOf('--engine')
  const engine = at >= 0 ? args[at + 1] : undefined
  if (at >= 0 && !engine) throw new Error('--engine needs a name')
  const words = at < 0 ? args : args.filter((_, i) => i !== at && i !== at + 1)
  if (words.length < 1 || words.length > 2) throw new Error(usage)
  const url = words.at(-1) as string
  if (!/^https?:\/\//i.test(url))
    throw new Error(`${url} is not an http or https address. ${usage}`)
  const engines: readonly string[] = TOOL_DEFAULTS.browserEngines
  if (engine !== undefined && !engines.includes(engine))
    throw new Error(`--engine is one of ${engines.join(', ')}`)
  return {
    id: words.length === 2 ? words[0] : undefined,
    url,
    engine: engine as BrowserEngine | undefined,
  }
}

/** A new sandbox's request: the host's browser template when it has one (`browser-kitesurf`
 * for Kitesurf), since a container's browser is that template's. Without one, an ordinary
 * sandbox: a process host renders with its own browser, and a container host's refusal names
 * the template to create. */
async function request(client: Hermitbox, engine?: BrowserEngine) {
  const name = engine === 'kitesurf' ? 'browser-kitesurf' : 'browser'
  const names = (await client.templates()).map(
    (template) => (template as { name?: unknown }).name,
  )
  return names.includes(name) ? { template: name } : {}
}

export async function screenshot(
  client: Hermitbox,
  args: string[],
  out: NodeJS.WriteStream = process.stdout,
) {
  const { id, url, engine } = screenshotArgs(args)
  // A PNG in a terminal is noise: it goes to a file or a pipe.
  if (out.isTTY) throw new Error(`Redirect the PNG to a file. ${usage}`)
  const box = await client.sandbox(id ?? (await request(client, engine)))
  try {
    const png = await box.browser.screenshot(url, engine ? { engine } : {})
    await new Promise<void>((resolve, reject) =>
      out.write(png, (error) => (error ? reject(error) : resolve())),
    )
  } finally {
    if (!id) await box.delete()
  }
}
