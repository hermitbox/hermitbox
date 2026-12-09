// SPDX-License-Identifier: Apache-2.0
/**
 * The parts of the Workers runtime the box demo uses, typed here so the repository's one
 * TypeScript check covers this example without installing the Workers type package: Durable
 * Object state and storage, alarms, namespaces, the static assets binding and `WebSocketPair`.
 * It describes the runtime; it implements nothing.
 */

import { StatusCodes } from 'http-status-codes'

export type Storage = {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export type ObjectState = {
  storage: Storage
  blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T>
}

export type ObjectStub = { fetch(request: Request): Promise<Response> }

export type ObjectId = { toString(): string }

export type Namespace = {
  idFromName(name: string): ObjectId
  idFromString(id: string): ObjectId
  newUniqueId(): ObjectId
  get(id: ObjectId): ObjectStub
}

export type Env = {
  COMPUTERS: Namespace
  CAPACITY: Namespace
  ASSETS: { fetch(request: Request): Promise<Response> }
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  TURNSTILE_SITE_KEY: string
  TURNSTILE_SECRET: string
  /** The image a computer runs; `inside.ts`'s `DEFAULT_IMAGE` without it. */
  BOX_IMAGE?: string
  [name: string]: unknown
}

/** A socket the Worker holds: the browser's end of a `WebSocketPair`, or an outgoing one. */
export type ServerSocket = WebSocket & { accept(): void }

/** `new WebSocketPair()`: the page's end, and the Worker's. */
export function socketPair(): { client: WebSocket; server: ServerSocket } {
  const Pair = (
    globalThis as unknown as {
      WebSocketPair: new () => Record<0 | 1, WebSocket>
    }
  ).WebSocketPair
  const pair = new Pair()
  return { client: pair[0], server: pair[1] as ServerSocket }
}

/** A response that hands the page its end of a socket, as the Workers runtime takes it. */
export function upgraded(client: WebSocket): Response {
  return new Response(null, {
    status: StatusCodes.SWITCHING_PROTOCOLS,
    webSocket: client,
  } as ResponseInit)
}
