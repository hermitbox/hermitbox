/**
 * Pages for the machine, from the browser Worker (`examples/browser-worker`,
 * a Kitesurf engine in its own Worker) over a service binding: the guest has
 * no network and no room for a browser, so the object asks that Worker and
 * hands the guest the page's text or a PNG.
 *
 * Not for limits (each box's page budget is box.ts's, from limits.ts).
 */

/** What the object needs to reach the browser Worker. */
export interface BrowserEnv {
  /** The browser Worker, by service binding (wrangler.toml). */
  BROWSER?: Fetcher
  /** Its shared secret (`wrangler secret put BROWSER_SECRET`). */
  BROWSER_SECRET?: string
}

export type Page =
  | { kind: 'text'; title: string; text: string; truncated: boolean }
  | { kind: 'png'; bytes: Uint8Array }
  | { kind: 'error'; message: string }

/** Asks the browser Worker for `url`'s text, or with `screenshot` for a PNG. */
export async function fetchPage(
  env: BrowserEnv,
  url: string,
  screenshot: boolean,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<Page> {
  if (!env.BROWSER || !env.BROWSER_SECRET)
    return {
      kind: 'error',
      message: 'this box has no browser (BROWSER is not bound)',
    }
  // Never longer than the timeout, and stopped when the guest's command is
  // gone (Ctrl-C), so `hbx` can't hang on a browser that doesn't answer.
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal
    ? AbortSignal.any([timeout, options.signal])
    : timeout
  let answer: Response
  try {
    // The binding ignores the host; the path and method are the API's.
    answer = await env.BROWSER.fetch('https://browser/', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.BROWSER_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(screenshot ? { url, screenshot: true } : { url }),
      signal,
    })
  } catch (error) {
    if (timeout.aborted)
      return {
        kind: 'error',
        message: `the browser didn't answer in ${options.timeoutMs / 1000} s`,
      }
    if (options.signal?.aborted)
      return { kind: 'error', message: 'stopped before the browser answered' }
    return { kind: 'error', message: `the browser failed: ${String(error)}` }
  }
  if (!answer.ok) {
    const said = (await answer.text()).slice(0, 500).trim()
    return {
      kind: 'error',
      message: `the browser answered ${answer.status}${said ? `: ${said}` : ''}`,
    }
  }
  if (screenshot)
    return { kind: 'png', bytes: new Uint8Array(await answer.arrayBuffer()) }
  const page = (await answer.json()) as {
    title?: string
    text?: string
    truncated?: boolean
  }
  return {
    kind: 'text',
    title: page.title ?? '',
    text: page.text ?? '',
    truncated: page.truncated === true,
  }
}
