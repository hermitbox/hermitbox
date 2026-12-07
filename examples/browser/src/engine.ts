/**
 * A page's screenshot from the browser engine (`examples/browser-worker`,
 * Kitesurf in its own Worker), over a service binding with its shared secret.
 * One screenshot is two Dynamic Workers on the engine's side: the page and
 * the renderer.
 *
 * Not for limits (browser.ts and gate.ts) or for keeping pages (pages.ts).
 */

/** What the browser object needs to reach the engine. */
export interface EngineEnv {
  /** The engine Worker, by service binding (wrangler.toml). */
  ENGINE?: Fetcher
  /** Its shared secret (`wrangler secret put BROWSER_SECRET`). */
  BROWSER_SECRET?: string
}

export type Shot =
  | { ok: true; png: Uint8Array }
  | { ok: false; message: string }

/** Asks the engine for `url`'s screenshot, within `timeoutMs`. */
export async function screenshot(
  env: EngineEnv,
  url: string,
  timeoutMs: number,
): Promise<Shot> {
  if (!env.ENGINE || !env.BROWSER_SECRET)
    return { ok: false, message: 'this demo has no engine bound (ENGINE)' }
  let answer: Response
  try {
    // The binding ignores the host; the path and method are the engine's API.
    answer = await env.ENGINE.fetch('https://engine/', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.BROWSER_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url, screenshot: true }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const late = error instanceof DOMException && error.name === 'TimeoutError'
    return {
      ok: false,
      message: late
        ? `the page didn't finish in ${timeoutMs / 1000} s`
        : `the page didn't load: ${String(error)}`,
    }
  }
  if (!answer.ok) {
    // The engine answers its refusals as {"error":{"message"}}.
    const body = (await answer.json().catch(() => null)) as {
      error?: { message?: string }
    } | null
    return {
      ok: false,
      message: body?.error?.message ?? `the page didn't load (error ${answer.status})`,
    }
  }
  try {
    return { ok: true, png: new Uint8Array(await answer.arrayBuffer()) }
  } catch (error) {
    // The answer started but its body broke off, or ran past the deadline.
    return { ok: false, message: `the screenshot didn't arrive: ${String(error)}` }
  }
}
