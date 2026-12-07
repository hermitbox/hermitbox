// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The supervisor behind `hermitbox db`: one process per user, as that user. It holds each
 * database's port on 127.0.0.1 whether the database is awake or asleep. A connection to a
 * sleeping one starts its backend first, a process of its own (`db-backend.ts`), and the
 * supervisor carries the connection's bytes to that backend's Unix socket. A database with no
 * connection for the idle time sleeps: its backend ends, so it holds no memory, its data stays on
 * disk and its port stays held, so the next connection wakes it. Each database is one Postgres
 * backend that every connection shares. The supervisor itself never loads PGlite.
 *
 * The verbs reach it over HTTP on a Unix socket in the runtime directory (`db.ts`). Not for
 * parsing the command line or printing to a person.
 */
import { cp, mkdir, rm } from 'node:fs/promises'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import type { Subprocess } from 'bun'
import { createScramSha256Data, type ScramSha256Data } from 'pg-gateway'
import { SECOND_MS } from '../../control/src/durations.ts'
import { bundleBinary } from '../../deploy/local-layout.ts'
import type { BackendAnswer, BackendMessage } from './db-backend.ts'
import { admit, afterAuthentication } from './db-gate.ts'
import { Names } from './db-names.ts'
import {
  checkName,
  type Database,
  type DbPaths,
  dataDir,
  newPassword,
  nextPort,
  readRecord,
  urlFor,
  writeRecord,
} from './db-store.ts'
import { IDLE_MS } from './db-verbs.ts'

const SWEEP_MS = 15 * SECOND_MS
/** How long a backend has to start, or to close cleanly when told to stop. */
const BACKEND_MS = 30 * SECOND_MS
/** A Unix socket's path, NUL included, fits `sun_path` (108 bytes on Linux, `sys/un.h`). */
const UNIX_PATH_BYTES = 108

type Awake = {
  child: Subprocess<'ignore', 'inherit', 'inherit'>
  socket: string
  /** Dumps asked for and not yet written, by id. */
  dumps: Map<number, () => void>
}

/** How this program runs itself. In the release bundle the CLI is started through the
 * bundle's loader (`bin/hermitbox` runs `lib/ld-linux… hermitbox.real`), so
 * `process.execPath` is the loader and only the wrapper starts it again with its libraries.
 * Elsewhere, the compiled binary alone, or Bun with the entrypoint. */
export function selfCommand() {
  const compiled = Bun.main.startsWith('/$bunfs/')
  return [
    bundleBinary('hermitbox', process.execPath),
    ...(compiled || process.env.HERMITBOX_BUNDLE_DIR ? [] : [Bun.main]),
  ]
}

type Held = {
  database: Database
  listener: Server
  awake?: Awake
  /** Waking, sleeping and copying the files, one at a time: a backend never starts while
   * another still holds the data directory, nor while its files are being copied. */
  lifecycle: Promise<unknown>
  /** Its clients' sockets, so removing it can close them. */
  clients: Set<Socket>
  /** What a client proves it knows the database's password with (`db-gate.ts`), derived once. */
  scram: Promise<ScramSha256Data>
  /** Set once `rm` or shutdown has begun: nothing may wake it again. */
  removed?: true
  connections: number
  lastUsed: number
}

/** What the verbs read about one database: its password is in its URL alone. */
export type DatabaseView = Omit<Database, 'password'> & {
  url: string
  state: 'awake' | 'asleep'
  connections: number
}

export class Supervisor {
  readonly #held = new Map<string, Held>()
  readonly #paths: DbPaths
  readonly #idleMs: number
  /** One change to the record at a time: create, fork and rm wait their turn. */
  #changing: Promise<unknown> = Promise.resolve()
  /** Connections taken so far, for each one's statement-name prefix. */
  #connected = 0
  /** Set once `stop` has begun: no new change to the record starts. */
  #stopping = false
  #dumped = 0
  readonly #command: string[]

  constructor(paths: DbPaths, idleMs = IDLE_MS, command = selfCommand()) {
    this.#paths = paths
    this.#idleMs = idleMs
    this.#command = command
  }

  /** Runs `hermitbox db instance <mode> …` to its end. */
  async #once(...args: string[]) {
    const child = Bun.spawn([...this.#command, 'db', 'instance', ...args], {
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if ((await child.exited) !== 0)
      throw new Error(`The database backend failed (${args[0]})`)
  }

  /** Holds every recorded database's port. */
  async start() {
    try {
      for (const database of readRecord(this.#paths)) await this.#hold(database)
    } catch (error) {
      // A port another program took: let go of the ones already held, so a retry can bind them.
      await Promise.all(
        [...this.#held.values()].map(
          (held) => new Promise((resolve) => held.listener.close(resolve)),
        ),
      )
      this.#held.clear()
      throw error
    }
    setInterval(() => void this.#sweep(), SWEEP_MS).unref()
  }

  list(): DatabaseView[] {
    return [...this.#held.values()].map((held) => this.#view(held))
  }

  get(name: string): DatabaseView {
    return this.#view(this.#find(name))
  }

  #view(held: Held): DatabaseView {
    const { password: _password, ...database } = held.database
    return {
      ...database,
      url: urlFor(held.database),
      state: held.awake ? 'awake' : 'asleep',
      connections: held.connections,
    }
  }

  #find(name: string) {
    const held = this.#held.get(name)
    if (!held) throw new NotFound(`No database called ${name}`)
    return held
  }

  #turn<T>(work: () => Promise<T>): Promise<T> {
    if (this.#stopping)
      return Promise.reject(new Error('The database supervisor is stopping'))
    const next = this.#changing.then(work, work)
    this.#changing = next.catch(() => undefined)
    return next
  }

  /** Makes an empty database, starts it once so its files exist, and lets it sleep. */
  create(name: string) {
    return this.#turn(async () => {
      checkName(name)
      if (this.#held.has(name)) throw new Conflict(`${name} already exists`)
      const database = await this.#plan(name, null)
      const dir = dataDir(this.#paths, name)
      await this.#undoing(name, dir, async () => {
        // Files no record names are a removal that did not finish: they are not this database.
        await rm(dir, { recursive: true, force: true })
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await this.#once('init', dir)
        await this.#hold(database)
        this.#commit(database)
      })
      return this.get(name)
    })
  }

  /** Copies `from` into a new database `to`. An awake source keeps its connections: the copy
   * is PGlite's own dump of its data directory. A sleeping one is copied as its files are. */
  fork(from: string, to: string) {
    return this.#turn(async () => {
      checkName(to)
      const source = this.#find(from)
      if (this.#held.has(to)) throw new Conflict(`${to} already exists`)
      const target = dataDir(this.#paths, to)
      await rm(target, { recursive: true, force: true })
      const database = await this.#plan(to, from)
      await this.#undoing(to, target, async () => {
        await this.#locked(source, async () => {
          if (source.awake) {
            const dump = join(this.#paths.root, `${to}.dump.tar`)
            await this.#dump(source.awake, dump)
            await mkdir(target, { recursive: true, mode: 0o700 })
            try {
              await this.#once('seed', target, dump)
            } finally {
              await rm(dump, { force: true })
            }
          } else
            await cp(dataDir(this.#paths, from), target, {
              recursive: true,
              errorOnExist: true,
            })
        })
        await this.#hold(database)
        this.#commit(database)
      })
      return this.get(to)
    })
  }

  /** The record a new database will have, on the first free port. It is written only once
   * the database's files exist and its port is held (`#commit`). */
  async #plan(name: string, forkOf: string | null): Promise<Database> {
    return {
      name,
      port: await nextPort(readRecord(this.#paths), portFree),
      createdAt: new Date().toISOString(),
      forkOf,
      password: newPassword(),
    }
  }

  #commit(database: Database) {
    writeRecord(this.#paths, [...readRecord(this.#paths), database])
  }

  /** Runs `work`, which makes database `name`'s files in `dir`, holds its port and records it.
   * If any step fails, the port is let go and the files go, and nothing is recorded. */
  async #undoing(name: string, dir: string, work: () => Promise<void>) {
    try {
      await work()
    } catch (error) {
      const held = this.#held.get(name)
      if (held) {
        this.#held.delete(name)
        await new Promise((resolve) => held.listener.close(resolve))
      }
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }

  /** Closes the database's connections and its PGlite; the next connection wakes it. */
  async sleep(name: string) {
    const held = this.#find(name)
    await this.#sleep(held)
    return this.#view(held)
  }

  rm(name: string) {
    return this.#turn(async () => {
      const held = this.#find(name)
      // The record first: if it cannot be written, nothing has changed and rm can be retried.
      writeRecord(
        this.#paths,
        readRecord(this.#paths).filter((database) => database.name !== name),
      )
      // Then no new connection and no wake; the backend ends and its clients are closed, and
      // only then do its files go. The listener's close waits for those clients.
      this.#held.delete(name)
      await this.#close(held)
      await this.#locked(held, () =>
        rm(dataDir(this.#paths, name), { recursive: true, force: true }),
      )
      return { name, deleted: true }
    })
  }

  async #hold(database: Database) {
    const held: Held = {
      database,
      listener: createServer((socket) => this.#connection(held, socket)),
      scram: createScramSha256Data(database.password),
      connections: 0,
      lastUsed: Date.now(),
      lifecycle: Promise.resolve(),
      clients: new Set(),
    }
    await new Promise<void>((resolve, reject) => {
      held.listener.once('error', reject)
      held.listener.listen(database.port, '127.0.0.1', () => resolve())
    })
    this.#held.set(database.name, held)
  }

  /** A client's connection: once the client proves the database's password (`db-gate.ts`),
   * wakes the database if it sleeps, then carries the client's messages to it under the
   * connection's own statement names (`db-names.ts`) and its answers back as they are. */
  #connection(held: Held, client: Socket) {
    held.connections++
    held.lastUsed = Date.now()
    held.clients.add(client)
    client.pause()
    const names = new Names(`h${(++this.#connected).toString(36)}_`)
    let closed = false
    let awake: Awake | undefined
    const done = () => {
      if (closed) return
      closed = true
      held.clients.delete(client)
      held.connections--
      held.lastUsed = Date.now()
      // The backend outlives the connection: drop what it prepared there, if it is still up.
      if (awake && held.awake === awake)
        for (const name of names.statements) tell(awake, { deallocate: name })
    }
    client.on('close', done)
    client.on('error', done)
    let startup: Uint8Array
    held.scram
      .then((scram) => admit(client, scram))
      .then((message) => {
        startup = message
        return closed ? undefined : this.#wake(held)
      })
      .then(
        (ready) => {
          if (closed || !ready) return
          awake = ready
          const backend = connect(ready.socket)
          backend.on('error', () => client.destroy())
          client.on('error', () => backend.destroy())
          backend.on('close', () => client.destroy())
          client.on('close', () => backend.destroy())
          client.on('data', (chunk: Buffer) => {
            held.lastUsed = Date.now()
            try {
              // A backend slower than its client holds the client back, not the supervisor's memory.
              if (!backend.write(names.push(chunk))) {
                client.pause()
                backend.once('drain', () => client.resume())
              }
            } catch {
              client.destroy()
            }
          })
          // The backend answers the client's startup as before; the gate already said it is in.
          backend.write(names.push(startup))
          const answer = afterAuthentication((bytes) => backend.write(bytes))
          backend.on('data', (chunk: Buffer) => {
            if (!client.write(answer(chunk))) {
              backend.pause()
              client.once('drain', () => backend.resume())
            }
          })
          client.resume()
        },
        (error: unknown) => {
          console.error(
            `db ${held.database.name}: could not wake: ${error instanceof Error ? error.message : String(error)}`,
          )
          client.destroy()
        },
      )
  }

  /** Runs `work` once everything before it on this database's lifecycle has finished. */
  #locked<T>(held: Held, work: () => Promise<T>): Promise<T> {
    const next = held.lifecycle.then(work, work)
    held.lifecycle = next.catch(() => undefined)
    return next
  }

  #wake(held: Held): Promise<Awake> {
    return this.#locked(held, async () => {
      if (held.removed)
        throw new NotFound(`${held.database.name} is deleted or shutting down`)
      if (held.awake) return held.awake
      // Beside the control socket, named by port: short, whatever the database's name.
      const socket = join(
        dirname(this.#paths.socket),
        `db-${held.database.port}.sock`,
      )
      if (Buffer.byteLength(socket) >= UNIX_PATH_BYTES)
        throw new Error(
          `The socket path ${socket} is longer than Linux allows; set XDG_RUNTIME_DIR to a shorter directory`,
        )
      await mkdir(dirname(socket), { recursive: true, mode: 0o700 })
      await rm(socket, { force: true })
      let ready!: () => void
      const started = new Promise<void>((resolve) => {
        ready = resolve
      })
      const dumps = new Map<number, () => void>()
      const child = Bun.spawn(
        [
          ...this.#command,
          'db',
          'instance',
          'serve',
          dataDir(this.#paths, held.database.name),
          socket,
        ],
        {
          stdin: 'ignore',
          stdout: 'inherit',
          stderr: 'inherit',
          ipc(message: BackendAnswer) {
            if ('ready' in message) ready()
            else dumps.get(message.dumped)?.()
          },
        },
      )
      const ended = child.exited.then((code) => {
        throw new Error(`its backend ended (${code}) before it was ready`)
      })
      try {
        await Promise.race([started, ended, timeout('start')])
      } catch (error) {
        // A backend that did not come up is stopped before anything else may try.
        child.kill('SIGKILL')
        await child.exited
        await rm(socket, { force: true })
        throw error
      }
      const awake: Awake = { child, socket, dumps }
      // A backend that ends by itself leaves the database asleep, not broken.
      child.exited.then(() => {
        if (held.awake === awake) held.awake = undefined
      })
      held.awake = awake
      return awake
    })
  }

  /** Has an awake backend write its data directory to `path`, keeping its connections. */
  #dump(awake: Awake, path: string) {
    const id = ++this.#dumped
    const written = new Promise<void>((resolve) => awake.dumps.set(id, resolve))
    tell(awake, { dump: path, id })
    return Promise.race([written, timeout('dump')]).finally(() =>
      awake.dumps.delete(id),
    )
  }

  /** Stops the backend, if `still` holds once the database's turn comes, and waits for its
   * process to end and its socket to go before anything else may wake it. */
  #sleep(held: Held, still: () => boolean = () => true) {
    return this.#locked(held, async () => {
      const awake = held.awake
      if (!awake || !still()) return
      held.awake = undefined
      tell(awake, { stop: true })
      await Promise.race([awake.child.exited, timeout('stop')]).catch(() =>
        awake.child.kill('SIGKILL'),
      )
      await awake.child.exited
      await rm(awake.socket, { force: true })
    })
  }

  /** Puts to sleep every database that has had no connection for the idle time. */
  async #sweep() {
    const now = Date.now()
    for (const held of this.#held.values())
      if (
        held.awake &&
        held.connections === 0 &&
        now - held.lastUsed >= this.#idleMs
      )
        // A connection may come while it waits its turn; then it stays awake.
        await this.#sleep(
          held,
          () =>
            held.connections === 0 &&
            Date.now() - held.lastUsed >= this.#idleMs,
        ).catch((error: unknown) =>
          console.error(`db ${held.database.name}: could not sleep: ${error}`),
        )
  }

  /** Ends a database's service: no new connection or wake, its backend stopped, its clients
   * closed and its listener closed. */
  async #close(held: Held) {
    held.removed = true
    const closed = new Promise((resolve) => held.listener.close(resolve))
    await this.#sleep(held)
    for (const client of held.clients) client.destroy()
    await closed
  }

  /** A clean exit: no new change starts, the one under way (a create or fork still writing its
   * files) finishes, and then every database stops taking connections and its backend ends. */
  async stop() {
    this.#stopping = true
    await this.#changing
    await Promise.all([...this.#held.values()].map((held) => this.#close(held)))
  }
}

function tell(awake: Awake, message: BackendMessage) {
  try {
    awake.child.send(message)
  } catch {
    // The backend has ended; there is nothing left to tell it.
  }
}

function timeout(what: string) {
  return new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`The database backend did not ${what} in time`)),
      BACKEND_MS,
    ).unref(),
  )
}

export class NotFound extends Error {}
export class Conflict extends Error {}

function portFree(port: number) {
  return new Promise<boolean>((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}
