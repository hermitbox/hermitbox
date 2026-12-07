/**
 * A Linux machine kept in a Durable Object's SQLite: the part of the box
 * example an Agent needs, as one class.
 *
 * The kernel is unkernel's, run unmodified; the disk is rows in the object's
 * SQLite (disk.ts) and sleep is a snapshot of the guest's memory in the same
 * database (snapshot.ts). Commands run through unkernel's exec, so the guest
 * needs no console. The class keeps nothing outside its SQLite rows that it
 * can't rebuild, so the object holding it may be evicted while it sleeps.
 *
 * It is not a sandbox host: one machine, no network, the isolation of
 * WebAssembly and unkernel's host interface inside a V8 isolate. A request
 * for stronger isolation is refused (`checkIsolation`).
 *
 * Parts (`linux/`): linux.ts (this class), disk.ts (the SQLite block
 * device), snapshot.ts (snapshots in SQLite rows), points.ts (rewind points:
 * copies of the whole machine), guest.ts (the files laid
 * over unkernel's base system at boot).
 */
import {
  bundledBoot,
  createKernel,
  type HostCommand,
  readKwsparse,
} from 'unkernel/web'
import { CHUNK, createDiskTables, type Sql, SqlDisk, seedDisk } from './disk.ts'
import { initramfs } from './guest.ts'
import {
  createPointTables,
  dropPoint,
  finishPoint,
  hasPoint,
  listPoints,
  type PointRow,
  type PointTable,
  readPointRows,
  restorePoint,
  savePoint,
  writePointRows,
} from './points.ts'
import {
  createSnapshotTables,
  dropSnapshot,
  loadSnapshot,
  saveSnapshot,
} from './snapshot.ts'

type Kernel = Awaited<ReturnType<typeof createKernel>>

/** A wake `drop()` gave up on: the machine keeps its snapshot. */
export class Dropped extends Error {}

/** The isolation this machine gives: WebAssembly's, in a V8 isolate. */
export const ISOLATION = 'wasm-linux'

/** What each stronger isolation needs, which a Durable Object doesn't have. */
const NEEDS: Record<string, string> = {
  process: 'a Hermitbox node (a Linux host): processes there run on its kernel',
  container:
    'a Hermitbox node with a container runtime (rootless Podman or Docker)',
  gvisor: 'a Hermitbox node with gVisor (runsc)',
  vm: 'a Hermitbox node with KVM (/dev/kvm) for a microVM',
}

export class IsolationRefused extends Error {
  constructor(readonly isolation: string) {
    super(
      NEEDS[isolation]
        ? `isolation "${isolation}" needs ${NEEDS[isolation]}; this machine is unkernel in a V8 isolate ("${ISOLATION}"), which has none of that`
        : `isolation "${isolation}" is unknown; this machine gives "${ISOLATION}"`,
    )
    this.name = 'IsolationRefused'
  }
}

/** Accepts "wasm-linux" or nothing; refuses anything stronger, naming what it needs. */
export function checkIsolation(requested?: string): typeof ISOLATION {
  if (requested === undefined || requested === ISOLATION) return ISOLATION
  throw new IsolationRefused(requested)
}

export interface LinuxOptions {
  /** The machine's host name. */
  name: string
  /** The unkernel module (wrangler bundles the .wasm as a compiled module). */
  kernel: WebAssembly.Module
  memoryMiB: number
  /** Disk the guest may fill, as stored 4 KiB rows. */
  diskBytes: number
  /** Only "wasm-linux"; stronger isolation is refused. */
  isolation?: string
  /** Programs in the guest's PATH that call back into the host. */
  commands?: Record<string, HostCommand>
  /**
   * Called as each command, snapshot or rewind starts its turn, after the
   * ones queued before it; a throw refuses it. A budget is checked here, so
   * calls queued together can't all pass it before any of them runs.
   */
  admit?: () => void
  /**
   * Called each time the kernel starts (true) or stops (false), wherever
   * that happens, so a caller can count how long it ran.
   */
  running?: (on: boolean) => void
}

export interface RunResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export type Wake = { how: 'running' | 'booted' | 'restored'; evicted: boolean }

/** What one command may print in all before unkernel stops collecting it. */
const MAX_BUFFER = 1024 * 1024

/** Quotes one word for sh. */
function quote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`
}

export class Linux {
  readonly isolation = ISOLATION
  #sql: Sql
  #options: LinuxOptions
  #vm: Kernel | null = null
  #busy: Promise<unknown> | null = null
  /** Rejects the step holding the lock, when `drop()` gives up on it. */
  #abandon: ((error: Dropped) => void) | null = null
  /** Raised by `drop()`: work begun before it changes nothing once it ends. */
  #generation = 0
  /** The kernel a snapshot in progress took, for `drop()` to stop. */
  #snapshotting: Kernel | null = null
  /** Set once this instance has slept: a wake without it came after an eviction. */
  #sleptHere = false
  /** Set by stop(): the machine is being deleted and never wakes again. */
  #closed = false
  /** The command, snapshot or sleep running now; the next starts after it. */
  #runs: Promise<unknown> = Promise.resolve()

  constructor(sql: Sql, options: LinuxOptions) {
    checkIsolation(options.isolation)
    this.#sql = sql
    this.#options = options
    createDiskTables(sql)
    createSnapshotTables(sql)
    createPointTables(sql)
  }

  /** Makes the disk from the kernel's template, once. */
  async create(): Promise<void> {
    const made = this.#sql
      .exec("SELECT v FROM linux_disk WHERE k = 'size'")
      .toArray()
    if (made.length > 0) return
    const template = bundledBoot(this.#options.kernel).datadisk
    if (template === undefined)
      throw new Error('the kernel carries no data disk')
    seedDisk(this.#sql, await readKwsparse(template))
  }

  get name(): string {
    return this.#options.name
  }

  get state(): 'awake' | 'asleep' | 'off' {
    if (this.#vm) return 'awake'
    return this.#hasSnapshot() ? 'asleep' : 'off'
  }

  /** Bytes the disk and the saved memory take in SQLite. */
  usage(): { diskBytes: number; snapshotBytes: number } {
    const row = this.#sql
      .exec('SELECT coalesce(sum(length(data)), 0) AS n FROM linux_snap_parts')
      .toArray()[0]
    return {
      diskBytes: this.#disk().used() * CHUNK,
      snapshotBytes: Number(row?.n ?? 0),
    }
  }

  /** Boots the machine or restores its snapshot; a running one is left as it is. */
  async wake(): Promise<Wake> {
    return this.#one(() => this.#wake())
  }

  /** Saves the guest's memory into SQLite and stops the kernel. */
  async sleep(): Promise<{ bytes: number } | null> {
    // After any command already queued: a sleep never stops a running one.
    return this.#queue(() =>
      this.#one(async () => {
        const vm = this.#vm
        if (!vm) return null
        let bytes = 0
        this.#vm = null
        this.#snapshotting = vm
        const generation = this.#generation
        try {
          await vm.snapshot({
            stop: true,
            commit: (snapshot) => {
              // After drop() nothing is stored (snapshot(), below).
              if (generation !== this.#generation)
                throw new Dropped('the machine stopped answering')
              bytes = saveSnapshot(this.#sql, snapshot)
            },
          })
        } catch (error) {
          // unkernel gives the kernel up only once commit stored the snapshot.
          if (generation === this.#generation) this.#vm = vm
          throw error
        } finally {
          if (this.#snapshotting === vm) this.#snapshotting = null
        }
        if (generation !== this.#generation)
          throw new Dropped('the machine stopped answering')
        this.#sleptHere = true
        this.#options.running?.(false)
        return { bytes }
      }),
    )
  }

  /**
   * Keeps the whole machine as point `id` (its disk and memory, from one
   * instant). A running kernel is stopped at the snapshot and the machine
   * is left asleep: keeping it running would copy the guest's memory beside
   * the running one, and restoring it in the same request holds the memory
   * twice more; either went over a Durable Object's 128 MB (measured on
   * Cloudflare, 2026-12-06). The next command wakes it, as after a sleep.
   * With `keep` points already, the oldest is dropped first.
   */
  async snapshot(
    id: string,
    now: number,
    keep: number,
  ): Promise<{ id: string; bytes: number }> {
    return this.#queue(() =>
      this.#one(async () => {
        this.#options.admit?.()
        // A machine never started has nothing to keep yet: boot it first.
        if (!this.#vm && !this.#hasSnapshot()) await this.#wake()
        const points = listPoints(this.#sql)
        for (const old of points.slice(
          0,
          Math.max(0, points.length - keep + 1),
        ))
          dropPoint(this.#sql, old.id)
        const vm = this.#vm
        if (!vm) {
          // Asleep: its stored snapshot and disk rows are already one instant.
          return { id, bytes: savePoint(this.#sql, id, now) }
        }
        let bytes = 0
        this.#vm = null
        this.#snapshotting = vm
        const generation = this.#generation
        try {
          await vm.snapshot({
            // Synchronous, with the guest paused: the disk rows copied here
            // are the ones this memory saw. After drop() nothing is stored:
            // the rows may already be another kernel's.
            commit: (snapshot) => {
              if (generation !== this.#generation)
                throw new Dropped('the machine stopped answering')
              saveSnapshot(this.#sql, snapshot)
              bytes = savePoint(this.#sql, id, now)
            },
          })
        } catch (error) {
          // unkernel gives the kernel up only once commit stored the snapshot.
          if (generation === this.#generation) this.#vm = vm
          throw error
        } finally {
          if (this.#snapshotting === vm) this.#snapshotting = null
        }
        if (generation !== this.#generation)
          throw new Dropped('the machine stopped answering')
        this.#sleptHere = true
        this.#options.running?.(false)
        return { id, bytes }
      }),
    )
  }

  /** The machine's points, oldest first. */
  points(): { id: string; at: number; bytes: number }[] {
    return listPoints(this.#sql)
  }

  /**
   * Puts the machine back as it was at point `id`: its running kernel is
   * dropped unsaved and its disk and memory replaced by the point's. It is
   * left asleep there, and the next command resumes it (a restore in this
   * request too would hold the memory twice; see snapshot()).
   */
  async rewind(id: string): Promise<void> {
    return this.#queue(() =>
      this.#one(async () => {
        // Checked in its turn: a snapshot queued before it may have dropped
        // this point, and nothing is stopped for a rewind that can't happen.
        if (!hasPoint(this.#sql, id)) throw new Error(`no snapshot ${id}`)
        this.#options.admit?.()
        const generation = this.#generation
        const vm = this.#vm
        this.#vm = null
        if (vm) {
          await vm.stop()
          this.#options.running?.(false)
        }
        // Given up on while it stopped: another kernel may own the rows now.
        if (generation !== this.#generation)
          throw new Dropped('the machine stopped answering')
        restorePoint(this.#sql, id)
        this.#sleptHere = true
      }),
    )
  }

  /** One page of point `id`'s rows, for copying it into another machine. */
  pointRows(id: string, table: PointTable, after: number, bytes: number) {
    return readPointRows(this.#sql, id, table, after, bytes)
  }

  /** Adds rows of point `id` read from another machine. */
  putPointRows(id: string, table: PointTable, rows: PointRow[]): void {
    writePointRows(this.#sql, id, table, rows)
  }

  /** Records point `id` once all its rows were copied here. */
  finishPoint(id: string, at: number): void {
    finishPoint(this.#sql, id, at)
  }

  /** Runs an argument vector, waking the machine first if it sleeps. */
  async run(
    argv: readonly string[],
    options: { input?: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<RunResult> {
    if (argv.length === 0) throw new Error('an empty command')
    return this.#queue(async () => {
      this.#options.admit?.()
      // Woken here, not before waiting: a sleep may come between.
      await this.wake()
      const vm = this.#vm
      if (!vm) throw new Error('the machine is not running')
      const timeout = AbortSignal.timeout(options.timeoutMs)
      const result = await vm.exec(argv[0], argv.slice(1), {
        input: options.input,
        maxBuffer: MAX_BUFFER,
        signal: options.signal
          ? AbortSignal.any([timeout, options.signal])
          : timeout,
      })
      return {
        exitCode: result.exitCode,
        stdout: String(result.stdout),
        stderr: String(result.stderr),
      }
    })
  }

  /**
   * Runs `work` after everything queued before it. Commands, snapshots and
   * sleeps take turns: commands run at once in this guest have timed out
   * opening their session (measured on Cloudflare, 2026-12-06), and a sleep
   * or snapshot mustn't stop or copy the kernel under a running command.
   */
  #queue<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#runs.then(work)
    this.#runs = turn.catch(() => {})
    return turn
  }

  /** The machine's files, through the guest's own tools. */
  readonly files = {
    read: async (path: string, timeoutMs: number): Promise<string> => {
      const r = await this.run(['cat', '--', path], { timeoutMs })
      if (r.exitCode !== 0)
        throw new Error(r.stderr.trim() || `cannot read ${path}`)
      return r.stdout
    },
    write: async (
      path: string,
      text: string,
      timeoutMs: number,
    ): Promise<void> => {
      const target = quote(path)
      const r = await this.run(
        ['sh', '-c', `mkdir -p "$(dirname -- ${target})" && cat > ${target}`],
        { input: text, timeoutMs },
      )
      if (r.exitCode !== 0)
        throw new Error(r.stderr.trim() || `cannot write ${path}`)
    },
  }

  /**
   * Stops the kernel without saving it and keeps its snapshot, so the next
   * command restores the machine again: for a kernel that woke but doesn't
   * answer. Its stop is waited for at most `ms`.
   */
  async drop(ms: number): Promise<void> {
    // A wake or a snapshot that never finishes would hold the lock for good:
    // it is rejected first, and whatever it does once it ends is ignored.
    this.#generation++
    this.#abandon?.(new Dropped('the machine stopped answering'))
    const stopped = (vm: Kernel) =>
      Promise.race([
        vm.stop().catch(() => {}),
        new Promise((done) => setTimeout(done, ms)),
      ])
    // The kernel a stuck snapshot took is stopped at once, whichever kernel
    // a wake waiting behind it makes before this gets the lock.
    const stuck = this.#snapshotting
    this.#snapshotting = null
    const first = stuck ? stopped(stuck) : Promise.resolve()
    await this.#one(async () => {
      const vm = this.#vm
      this.#vm = null
      if (!vm) return
      this.#options.running?.(false)
      await stopped(vm)
    })
    await first
  }

  /**
   * Stops the kernel without saving it and forgets its snapshot (points
   * stay), for good: in its turn after a wake in progress, so a kernel that
   * wake makes is stopped too, and no later call wakes the machine again.
   */
  async stop(): Promise<void> {
    this.#closed = true
    await this.#one(async () => {
      const vm = this.#vm
      this.#vm = null
      if (vm) {
        await vm.stop()
        this.#options.running?.(false)
      }
      dropSnapshot(this.#sql)
    })
  }

  #hasSnapshot(): boolean {
    return (
      this.#sql.exec('SELECT 1 FROM linux_snap_head WHERE k = 0').toArray()
        .length > 0
    )
  }

  #disk(): SqlDisk {
    // One name for every machine's disk: a snapshot names the disk it saw,
    // and a fork restores another machine's snapshot on its copy of the rows.
    return new SqlDisk(this.#sql, this.#options.diskBytes / CHUNK, 'disk')
  }

  /** One wake, sleep or snapshot at a time. */
  async #one<T>(work: () => Promise<T>): Promise<T> {
    while (this.#busy) await this.#busy.catch(() => {})
    const dropped = new Promise<never>((_, reject) => {
      this.#abandon = reject
    })
    const run = Promise.race([work(), dropped])
    this.#busy = run
    try {
      return await run
    } finally {
      this.#busy = null
      this.#abandon = null
    }
  }


  /**
   * Makes a kernel; one made after `drop()` gave up on it is stopped, and one
   * that fails after it fails as `Dropped`, so the snapshot stays.
   */
  async #make(options: Parameters<typeof createKernel>[0]): Promise<Kernel> {
    const generation = this.#generation
    let vm: Kernel
    try {
      vm = await createKernel(options)
    } catch (error) {
      // A failure after drop() is no failure of this machine's snapshot.
      if (generation !== this.#generation)
        throw new Dropped('the machine stopped answering')
      throw error
    }
    if (generation !== this.#generation) {
      void vm.stop().catch(() => {})
      throw new Dropped('the machine stopped answering')
    }
    return vm
  }

  async #wake(): Promise<Wake> {
    if (this.#closed) throw new Error('the machine was deleted')
    if (this.#vm) return { how: 'running', evicted: false }
    const evicted = this.#hasSnapshot() && !this.#sleptHere
    const options = {
      kernel: this.#options.kernel,
      jit: false,
      disks: [this.#disk()],
      commands: this.#options.commands,
    }
    const snapshot = loadSnapshot(this.#sql)
    if (snapshot) {
      try {
        this.#vm = await this.#make({ ...options, restore: snapshot })
        this.#options.running?.(true)
        return { how: 'restored', evicted }
      } catch (error) {
        // Given up on, not failed: the snapshot stays for the next wake.
        if (error instanceof Dropped) throw error
        console.warn('restore failed; booting', String(error))
        dropSnapshot(this.#sql)
      }
    }
    const bundled = bundledBoot(this.#options.kernel).initrd
    if (bundled === undefined)
      throw new Error('the kernel carries no initramfs')
    this.#vm = await this.#make({
      ...options,
      memoryMiB: this.#options.memoryMiB,
      initrd: initramfs(bundled, this.#options.name),
      cmdline: 'console=hvc0 rdinit=/init quiet loglevel=3',
    })
    this.#options.running?.(true)
    return { how: 'booted', evicted: false }
  }
}
