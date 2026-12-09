/**
 * One visitor's browser while a page shows it: the DevTools connection to the Chromium in their
 * sandbox, its tabs, the screencast of the tab in front, and what the page asks of it (an
 * address, back and forward, a tab, a click or a key). Chromium draws the frames and answers
 * every command; this chooses which tab is shown and passes the rest through.
 *
 * Not for: making, waking or putting the sandbox to sleep (browser.ts), or reading the page's
 * messages (input.ts).
 */
import { address, credentials } from './address.ts'
import { Cdp, type CdpEvent } from './cdp.ts'
import { type Message, read, type View } from './input.ts'
import { limits } from './limits.ts'

/** A tab as the page lists it and as the browser keeps it between visits. */
export type Tab = { id: string; url: string; title: string }

/** What the session tells the page, besides frames. */
export type Out =
  | { t: 'tabs'; tabs: Tab[]; active: string }
  | { t: 'nav'; url: string; back?: boolean; forward?: boolean }
  | { t: 'note'; text: string }

type TargetInfo = {
  targetId: string
  type: string
  url: string
  title: string
  openerId?: string
}

/** Where an address bar sends text that isn't an address. */
const SEARCH = 'https://duckduckgo.com/?q='

/** What the address bar's text opens: the address it names, or a search for it. Text that
 * carries a user name or a password opens nothing (null), so it reaches no site or search. */
export function destination(typed: string): string | null {
  const text = typed.trim()
  if (credentials(text)) return null
  const named = /\s/.test(text) || !/[.:]/.test(text) ? null : address(text)
  return named ? named.href : SEARCH + encodeURIComponent(text)
}

/** What the page is told when an address carries a user name or a password. */
export const CREDENTIALS =
  'An address with a user name or password is not opened. Sign in on the page instead.'

/** The browser's own user agent without the word that tells sites it has no window, and for a
 * phone the form Chrome on Android sends, with the same version. */
export function agent(own: string, mobile: boolean): string {
  const version = own.match(/Chrome\/(\d+)/)?.[1] ?? ''
  const desktop = own.replace('HeadlessChrome', 'Chrome')
  return mobile && version
    ? `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Mobile Safari/537.36`
    : desktop
}

export class Session {
  readonly #cdp: Cdp
  readonly #send: (text: string) => void
  readonly #saved: (tabs: Tab[], active: string) => void
  readonly #tabs = new Map<string, Tab>()
  #order: string[] = []
  #active = ''
  #session = ''
  #view: View
  #userAgent = ''

  /** `send` reaches the page; `saved` keeps the tabs for the next visit. */
  constructor(
    socket: WebSocket,
    view: View,
    send: (text: string) => void,
    saved: (tabs: Tab[], active: string) => void,
    closed: () => void,
  ) {
    this.#view = view
    this.#send = send
    this.#saved = saved
    this.#cdp = new Cdp(socket, (event) => this.#event(event), closed)
  }

  get closed() {
    return this.#cdp.closed
  }

  /** Lists the tabs, reopens `reopen` in place of a fresh browser's blank one, and shows the
   * tab that was in front, `active`, or the first. */
  async open(reopen: Tab[], active: string): Promise<void> {
    // Sent together: Chromium answers them in order, and the visitor waits for one round trip.
    const [version, , , { targetInfos }] = await Promise.all([
      this.#cdp.send<{ userAgent: string }>('Browser.getVersion'),
      // Downloads would fill the sandbox's disk and nobody could open them.
      this.#cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }),
      this.#cdp.send('Target.setDiscoverTargets', { discover: true }),
      this.#cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets'),
    ])
    this.#userAgent = version.userAgent
    for (const info of targetInfos) this.#add(info)
    const blank = this.#order.every(
      (id) => this.#tabs.get(id)?.url === 'about:blank',
    )
    if (blank && reopen.length) {
      const old = [...this.#order]
      let front = ''
      for (const tab of reopen.slice(0, limits.tabs)) {
        const { targetId } = await this.#cdp.send<{ targetId: string }>(
          'Target.createTarget',
          { url: tab.url },
        )
        this.#add({ targetId, type: 'page', url: tab.url, title: tab.title })
        if (tab.id === active) front = targetId
      }
      for (const id of old) await this.#close(id)
      await this.#show(front || this.#order[0])
    } else if (this.#order.length)
      await this.#show(this.#tabs.has(active) ? active : this.#order[0])
    else await this.#newTab()
  }

  /** A new page shows this running browser: its size, its tabs and its address, and frames. */
  async resume(view: View): Promise<void> {
    this.#view = view
    this.#listTabs()
    const session = this.#session
    if (!session) return this.#newTab()
    await this.#present(session)
    this.#out({ t: 'nav', url: this.#tabs.get(this.#active)?.url ?? '' })
    await this.#navigation()
  }

  /** Answers one message from the page. */
  async message(data: string): Promise<void> {
    const message = read(data, this.#view)
    if (!message) return
    await this.#answer(message).catch((error: Error) =>
      this.#out({ t: 'note', text: error.message }),
    )
  }

  close() {
    this.#cdp.close()
  }

  async #answer(message: Message): Promise<void> {
    const session = this.#session
    switch (message.t) {
      case 'input':
        if (session)
          await this.#cdp.send(message.method, message.params, session)
        return
      case 'view':
        this.#view = message.view
        if (session) await this.#present(session)
        return
      case 'go': {
        if (!message.url.trim()) return
        const url = destination(message.url)
        if (!url) {
          this.#out({ t: 'note', text: CREDENTIALS })
          return
        }
        await this.#cdp.send('Page.navigate', { url }, session)
        return
      }
      case 'reload':
        await this.#cdp.send('Page.reload', {}, session)
        return
      case 'back':
      case 'forward': {
        const history = await this.#cdp.send<{
          currentIndex: number
          entries: { id: number }[]
        }>('Page.getNavigationHistory', {}, session)
        const entry =
          history.entries[
            history.currentIndex + (message.t === 'back' ? -1 : 1)
          ]
        if (entry)
          await this.#cdp.send(
            'Page.navigateToHistoryEntry',
            { entryId: entry.id },
            session,
          )
        return
      }
      case 'new':
        if (this.#order.length >= limits.tabs)
          return this.#out({
            t: 'note',
            text: `Your browser keeps ${limits.tabs} tabs at most. Close one first.`,
          })
        await this.#newTab()
        return
      case 'show':
        if (this.#tabs.has(message.tab)) await this.#show(message.tab)
        return
      case 'close':
        if (this.#tabs.has(message.tab)) await this.#close(message.tab)
        return
    }
  }

  async #newTab() {
    const { targetId } = await this.#cdp.send<{ targetId: string }>(
      'Target.createTarget',
      { url: 'about:blank' },
    )
    this.#add({ targetId, type: 'page', url: 'about:blank', title: '' })
    await this.#show(targetId)
  }

  async #close(id: string) {
    await this.#cdp
      .send('Target.closeTarget', { targetId: id })
      .catch(() => undefined)
    this.#remove(id)
  }

  /** Brings a tab to the front: its own session, the visitor's screen size, its frames. */
  async #show(id: string) {
    if (this.#session)
      void this.#cdp
        .send('Page.stopScreencast', {}, this.#session)
        .catch(() => undefined)
    const { sessionId } = await this.#cdp.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId: id, flatten: true },
    )
    this.#active = id
    this.#session = sessionId
    await Promise.all([
      this.#cdp.send('Page.enable', {}, sessionId),
      this.#cdp.send('Target.activateTarget', { targetId: id }),
      this.#present(sessionId),
    ])
    this.#listTabs()
    // The address at once; back and forward follow once Chromium has the tab's history, which
    // after a wake can take a moment.
    this.#out({ t: 'nav', url: this.#tabs.get(id)?.url ?? '' })
    await this.#navigation()
  }

  /** Sizes the tab to the visitor's screen, as a phone or a desktop, and starts its frames. */
  async #present(sessionId: string) {
    const view = this.#view
    // Sent together, in order: the first frame comes at the visitor's size. A screencast at
    // the last size, if any, stops first.
    await Promise.all([
      this.#cdp
        .send('Page.stopScreencast', {}, sessionId)
        .catch(() => undefined),
      this.#cdp.send(
        'Emulation.setDeviceMetricsOverride',
        {
          width: view.width,
          height: view.height,
          deviceScaleFactor: view.scale,
          mobile: view.mobile,
        },
        sessionId,
      ),
      this.#cdp.send(
        'Emulation.setUserAgentOverride',
        { userAgent: agent(this.#userAgent, view.mobile) },
        sessionId,
      ),
      // On a phone the page's pointer is a finger: Chromium turns it into touch, so a drag
      // scrolls.
      this.#cdp.send(
        'Emulation.setTouchEmulationEnabled',
        { enabled: view.mobile, maxTouchPoints: 1 },
        sessionId,
      ),
      this.#cdp.send(
        'Emulation.setEmitTouchEventsForMouse',
        { enabled: view.mobile, configuration: 'mobile' },
        sessionId,
      ),
      this.#cdp.send(
        'Page.startScreencast',
        {
          format: 'jpeg',
          quality: limits.quality,
          maxWidth: Math.round(view.width * view.scale),
          maxHeight: Math.round(view.height * view.scale),
        },
        sessionId,
      ),
    ])
  }

  async #navigation() {
    if (!this.#session) return
    const history = await this.#cdp
      .send<{ currentIndex: number; entries: { url: string }[] }>(
        'Page.getNavigationHistory',
        {},
        this.#session,
      )
      .catch(() => null)
    if (!history) return
    this.#out({
      t: 'nav',
      url: history.entries[history.currentIndex]?.url ?? '',
      back: history.currentIndex > 0,
      forward: history.currentIndex < history.entries.length - 1,
    })
  }

  #event(event: CdpEvent) {
    const { method, params, sessionId } = event
    if (method === 'Page.screencastFrame') {
      void this.#cdp
        .send(
          'Page.screencastFrameAck',
          { sessionId: params.sessionId },
          sessionId,
        )
        .catch(() => undefined)
      // Only the tab in front is shown; base64 needs no escaping inside a JSON string.
      if (sessionId === this.#session)
        this.#send(`{"t":"frame","d":"${params.data as string}"}`)
      return
    }
    if (method === 'Page.javascriptDialogOpening') {
      // An alert or a confirm would hold the page still: it is answered as an OK.
      void this.#cdp
        .send('Page.handleJavaScriptDialog', { accept: true }, sessionId)
        .catch(() => undefined)
      return
    }
    if (
      method === 'Page.domContentEventFired' ||
      method === 'Page.loadEventFired'
    ) {
      // Chromium tells of a new title only when asked.
      void this.#titles()
      return
    }
    if (
      (method === 'Page.frameNavigated' ||
        method === 'Page.navigatedWithinDocument') &&
      sessionId === this.#session
    ) {
      void this.#navigation()
      return
    }
    const info = params.targetInfo as TargetInfo | undefined
    if (method === 'Target.targetCreated' && info) {
      if (!this.#add(info)) return
      // A link that opens a new tab, from the tab in front, brings it to the front.
      if (info.openerId === this.#active && this.#order.length <= limits.tabs)
        void this.#show(info.targetId).catch(() => undefined)
      else if (this.#order.length > limits.tabs) void this.#close(info.targetId)
    } else if (method === 'Target.targetInfoChanged' && info) {
      const tab = this.#tabs.get(info.targetId)
      if (!tab) return
      tab.url = info.url
      tab.title = info.title
      this.#listTabs()
    } else if (method === 'Target.targetDestroyed') {
      this.#remove(params.targetId as string)
    }
  }

  /** Reads every tab's title again, and lists the tabs if one changed. */
  async #titles() {
    const { targetInfos } = (await this.#cdp
      .send('Target.getTargets')
      .catch(() => ({ targetInfos: [] }))) as { targetInfos: TargetInfo[] }
    let changed = false
    for (const info of targetInfos) {
      const tab = this.#tabs.get(info.targetId)
      if (!tab || (tab.title === info.title && tab.url === info.url)) continue
      tab.title = info.title
      tab.url = info.url
      changed = true
    }
    if (changed) this.#listTabs()
  }

  /** Adds a page target to the tabs; false for anything else, or one already listed. */
  #add(info: TargetInfo): boolean {
    if (info.type !== 'page' || this.#tabs.has(info.targetId)) return false
    this.#tabs.set(info.targetId, {
      id: info.targetId,
      url: info.url,
      title: info.title,
    })
    this.#order.push(info.targetId)
    this.#listTabs()
    return true
  }

  #remove(id: string) {
    if (!this.#tabs.delete(id)) return
    this.#order = this.#order.filter((tab) => tab !== id)
    if (id === this.#active) {
      this.#active = ''
      this.#session = ''
      const next = this.#order.at(-1)
      void (next ? this.#show(next) : this.#newTab()).catch(() => undefined)
    }
    this.#listTabs()
  }

  #listTabs() {
    const tabs = this.#order.flatMap((id) => {
      const tab = this.#tabs.get(id)
      return tab ? [tab] : []
    })
    this.#out({ t: 'tabs', tabs, active: this.#active })
    this.#saved(tabs, this.#active)
  }

  #out(message: Out) {
    this.#send(JSON.stringify(message))
  }
}
