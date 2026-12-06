// SPDX-License-Identifier: Apache-2.0
/** Callable native tool handles retain transport authority, not lifecycle state. Each mutation
 * is sent once; private SSH keys are deliberately absent from ordinary serialization. */
import type { Agent } from './agent.ts'
import type { components } from './generated/agent.ts'
import type { components as PublicComponents } from './generated/api.ts'
import { TOOL_DEFAULTS } from './generated/tools.ts'
import type { Transport } from './transport.ts'
import { HermitboxError } from './transport.ts'

type Schemas = components['schemas']
export type ToolAccess = Schemas['ToolAccess']
/** `chromium`, the default; `lightpanda`, which serves CDP without rendering pixels; or
 * `kitesurf`, which renders on workerd and has no screencast. */
export type BrowserEngine = Schemas['BrowserEngine']
export interface BrowserOptions {
  engine?: BrowserEngine
}
export type Mount = Schemas['MountView']
export type SshAddress = PublicComponents['schemas']['SshAddress']
export class SshAccess {
  #key: string
  #connect?: (attach?: (socket: WebSocket) => void) => Promise<WebSocket>
  constructor(
    readonly address: SshAddress,
    key: string,
    connect?: (attach?: (socket: WebSocket) => void) => Promise<WebSocket>,
  ) {
    if (address.transport !== 'tcp' && address.transport !== 'websocket')
      throw new HermitboxError(
        0,
        'unsupported',
        'SSH registration did not return a supported transport',
      )
    this.#key = key
    this.#connect = connect
  }
  get id() {
    return this.address.id
  }
  get host() {
    return this.address.host
  }
  get port() {
    return this.address.port
  }
  get user() {
    return this.address.user
  }
  get hostKey() {
    return this.address.hostKey
  }
  get expiresAt() {
    return this.address.expiresAt
  }
  get key() {
    return this.#key
  }
  get transport() {
    return this.address.transport
  }
  get webSocketUrl() {
    return this.address.webSocketUrl
  }
  connect(attach?: (socket: WebSocket) => void) {
    if (!this.address.webSocketUrl || !this.#connect)
      throw new HermitboxError(
        0,
        'unsupported',
        'This SSH lease does not advertise WebSocket transport',
      )
    return this.#connect(attach)
  }
  toJSON() {
    return this.address
  }
}
export function nativeTools(agent: Agent, api: Transport, id: string) {
  async function request<T>(path: string, method = 'POST', body?: unknown) {
    await agent.requireTools(TOOL_DEFAULTS.version)
    return agent.request<T>(`/_hermitbox/${path}`, method, body)
  }
  async function png(path: string, body?: unknown) {
    await agent.requireTools(TOOL_DEFAULTS.version)
    const response = await agent.raw(
      `/_hermitbox/${path}`,
      'POST',
      body === undefined ? undefined : JSON.stringify(body),
      body === undefined ? {} : { 'content-type': 'application/json' },
    )
    return new Uint8Array(await response.arrayBuffer())
  }
  const desktop = Object.assign(() => request<ToolAccess>('desktop'), {
    screenshot: () => png('desktop/screenshot'),
    click: (x: number, y: number) =>
      request<void>('desktop/click', 'POST', { x, y }),
    move: (x: number, y: number) =>
      request<void>('desktop/move', 'POST', { x, y }),
    type: (text: string) => request<void>('desktop/type', 'POST', { text }),
    key: (combo: string) => request<void>('desktop/key', 'POST', { combo }),
    scroll: (dx: number, dy: number) =>
      request<void>('desktop/scroll', 'POST', { dx, dy }),
  })
  async function engine(options: BrowserOptions) {
    if (options.engine && options.engine !== 'chromium')
      await agent.requireBrowserEngine(options.engine)
    return options.engine ? { engine: options.engine } : {}
  }
  const browser = Object.assign(
    async (options: BrowserOptions = {}) => {
      const body = await engine(options)
      return request<ToolAccess>(
        'browser',
        'POST',
        options.engine ? body : undefined,
      )
    },
    {
      /** Lightpanda renders no pixels, so a screenshot asked of it is refused. */
      screenshot: async (url: string, options: BrowserOptions = {}) =>
        png('browser/screenshot', { url, ...(await engine(options)) }),
    },
  )
  const path = `/v1/sandboxes/${encodeURIComponent(id)}/ssh`
  const ssh = Object.assign(
    async () => {
      const created = await request<Schemas['SshCreated']>('ssh')
      try {
        return new SshAccess(
          await api.request<SshAddress>(path, 'POST', { id: created.id }),
          created.key,
          (attach) =>
            agent.socket(
              `/_hermitbox/ssh/${encodeURIComponent(created.id)}/connect`,
              attach,
            ),
        )
      } catch (error) {
        await agent
          .request(
            `/_hermitbox/ssh/${encodeURIComponent(created.id)}`,
            'DELETE',
          )
          .catch(() => {})
        throw error
      }
    },
    {
      revoke: () => api.request<{ revoked: boolean }>(path, 'DELETE'),
      connect: (lease: string, attach?: (socket: WebSocket) => void) =>
        agent.socket(
          `/_hermitbox/ssh/${encodeURIComponent(lease)}/connect`,
          attach,
        ),
      connection: (lease: string) =>
        agent.connection(
          `/_hermitbox/ssh/${encodeURIComponent(lease)}/connect`,
        ),
    },
  )
  return {
    desktop,
    browser,
    ssh,
    mounts: async () =>
      (await request<{ mounts: Mount[] }>('mounts', 'GET')).mounts,
  }
}
