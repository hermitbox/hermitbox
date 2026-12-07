// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox screenshot [<sandbox-id>] <url>`: a web page as a sandbox's browser renders
 * it, written to stdout as a PNG. Without an ID it uses a new sandbox, deleted after, making
 * the host's browser template first when the host needs one and has none. Not for keeping a browser open: `sandbox browser` prints its CDP URL. */
import { type BrowserEngine, type Hermitbox, HermitboxError } from 'hermitbox'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'
import { builtinTemplate } from './builtin-template.ts'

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

/** The template a container host's browser for this engine comes from. */
const templateFor = (engine?: BrowserEngine) =>
  engine === 'kitesurf' ? 'browser-kitesurf' : 'browser'

/** Writes the PNG of `url` from `box`'s browser to `out`. */
async function shoot(
  box: Awaited<ReturnType<Hermitbox['sandbox']>>,
  url: string,
  engine: BrowserEngine | undefined,
  out: NodeJS.WriteStream,
) {
  const png = await box.browser.screenshot(url, engine ? { engine } : {})
  await new Promise<void>((resolve, reject) =>
    out.write(png, (error) => (error ? reject(error) : resolve())),
  )
}

/** One new sandbox, deleted after, with its PNG written. */
async function once(
  client: Hermitbox,
  request: { template?: string },
  url: string,
  engine: BrowserEngine | undefined,
  out: NodeJS.WriteStream,
) {
  const box = await client.sandbox(request)
  try {
    await shoot(box, url, engine, out)
  } finally {
    await box.delete()
  }
}

/** Without an ID: the host's browser template when it has one. Without one, an ordinary
 * sandbox, whose browser a process host serves itself; a container host refuses it as
 * unsupported, since its browser is the template's, so the template is made here, as
 * `template create` makes it, and the page is taken from it. */
async function fresh(
  client: Hermitbox,
  url: string,
  engine: BrowserEngine | undefined,
  out: NodeJS.WriteStream,
  say: (line: string) => void,
  turnOn: () => Promise<string | undefined>,
) {
  const name = templateFor(engine)
  const names = (await client.templates()).map(
    (template) => (template as { name?: unknown }).name,
  )
  if (names.includes(name))
    return once(client, { template: name }, url, engine, out)
  let refusal: HermitboxError
  try {
    return await once(client, {}, url, engine, out)
  } catch (error) {
    if (!(error instanceof HermitboxError) || error.code !== 'unsupported')
      throw error
    refusal = error
  }
  say(
    `This host's browser runs from the ${name} template, which it doesn't have yet: making it now (the first pull takes a while).`,
  )
  try {
    await client.template(
      builtinTemplate(name) as NonNullable<ReturnType<typeof builtinTemplate>>,
    )
  } catch (error) {
    const action = await turnOn().catch(() => undefined)
    throw new Error(
      `${refusal.message}. Making the ${name} template failed too: ${error instanceof Error ? error.message : String(error)}. ${action ?? 'Run `hermitbox doctor` on the host: it says what turns the container tier on.'}`,
    )
  }
  say(`Made the ${name} template; next time it is used at once.`)
  return once(client, { template: name }, url, engine, out)
}

export async function screenshot(
  client: Hermitbox,
  args: string[],
  out: NodeJS.WriteStream = process.stdout,
  say: (line: string) => void = (line) => console.error(line),
  /** What turns the host's container tier on, when it can be told. */
  turnOn: () => Promise<string | undefined> = async () => undefined,
) {
  const { id, url, engine } = screenshotArgs(args)
  // A PNG in a terminal is noise: it goes to a file or a pipe.
  if (out.isTTY) throw new Error(`Redirect the PNG to a file. ${usage}`)
  if (!id) return fresh(client, url, engine, out, say, turnOn)
  await shoot(await client.sandbox(id), url, engine, out)
}
