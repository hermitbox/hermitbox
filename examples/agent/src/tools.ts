/**
 * The model's tools for its Linux: the names, descriptions and input shapes
 * of the Hermitbox SDK's sandbox tools (run, read, write, snapshot, sleep,
 * wake), implemented on the `Linux` in this Durable Object.
 *
 * The SDK's `sandbox_run` runs only commands a project approved in advance;
 * here the machine is the agent's own, so any command runs. Output is
 * bounded as the SDK bounds it. Not for anything but this example's agent.
 */
import { type Tool, type ToolSet, tool } from 'ai'
import { PtyError } from 'unkernel/web'
import { z } from 'zod'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import { limits } from './limits.ts'
import type { Linux, Wake } from './linux/linux.ts'

const RUN_TIMEOUT_MS = SDK_DEFAULTS.runTimeoutSeconds * SDK_DEFAULTS.secondMs
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Keeps the first `limit` bytes of `text`, and says whether it cut. */
export function bound(
  text: string,
  limit: number,
): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text)
  if (bytes.length <= limit) return { text, truncated: false }
  // A cut through a character drops the partial character.
  return {
    text: decoder.decode(bytes.subarray(0, limit)).replace(/�$/, ''),
    truncated: true,
  }
}

/** What `within` rejects with once its time has passed. */
export class TimedOut extends Error {}

/** `promise`, or a `TimedOut` once `ms` have passed. */
export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut(`no answer in ${ms} ms`)), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/** A machine that woke and didn't answer: the turn ends with this message. */
export class MachineStuck extends Error {}

/** What the tools tell the page about the machine as they use it. */
export interface Observer {
  woke(wake: Wake): void
  /** The machine gave no answer within `seconds` and is woken once more. */
  retried(seconds: number): void
  slept(bytes: number): void
}

export function linuxTools(linux: Linux, observe: Observer) {
  const stuck = (seconds: number) => {
    void linux.drop(limits.wakeCheckMs)
    return new MachineStuck(
      `This agent's Linux stopped answering: it gave no answer within ${seconds} s. It can happen while other machines share its isolate, a fork's first wake included. Send the message again to retry from its last sleep, or delete the agent.`,
    )
  }
  // Before each tool call the machine is woken if it sleeps and asked for
  // one `true`, which a working machine answers in milliseconds. One that
  // doesn't is dropped unsaved and woken once more, which restores it from
  // its last sleep: the guest sometimes stops being run at all, its CPU
  // time near zero (L-143), and a fresh restore answers. A second failure
  // ends the answer. Calls made together share one check and its failure,
  // so none starts on a machine that didn't answer.
  let checking: Promise<void> | null = null
  const awake = () => {
    checking ??= check().finally(() => {
      checking = null
    })
    return checking
  }
  /** Seconds waited before the machine failed to answer, or null when it did. */
  const attempt = async (): Promise<number | null> => {
    let wait = limits.wakeMs
    try {
      const wake = await within(linux.wake(), limits.wakeMs)
      if (wake.how !== 'running') observe.woke(wake)
      wait = limits.wakeCheckMs
      await linux.run(['true'], { timeoutMs: limits.wakeCheckMs })
      return null
    } catch {
      return wait / 1000
    }
  }
  const check = async () => {
    const first = await attempt()
    if (first === null) return
    await linux.drop(limits.wakeCheckMs)
    observe.retried(first)
    const second = await attempt()
    if (second !== null) throw stuck(second)
  }
  // A command aborted at its time limit either ran too long or never got
  // its session; unkernel reports both as ABORTED. The machine is asked
  // with the same check: one that answers ran a command too long, which the
  // model is told, and the answer goes on; one that doesn't is stuck.
  const answered = async <T>(
    work: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    try {
      return await work
    } catch (error) {
      if (!(error instanceof PtyError) || error.code !== 'ABORTED') throw error
      if (signal?.aborted) throw error
      if ((await attempt()) !== null) throw stuck(RUN_TIMEOUT_MS / 1000)
      throw new Error(
        `The command ran past ${RUN_TIMEOUT_MS / 1000} s and was killed; the Linux is still running. Start a program that keeps running in the background, with & at the end.`,
      )
    }
  }
  return {
    sandbox_run: tool({
      description: 'Run a command and collect its bounded output',
      inputSchema: z.object({
        command: z.array(z.string()).min(1).max(256),
      }),
      execute: async ({ command }, { abortSignal }) => {
        await awake()
        abortSignal?.throwIfAborted()
        const result = await answered(
          linux.run(command, {
            timeoutMs: RUN_TIMEOUT_MS,
            signal: abortSignal,
          }),
          abortSignal,
        )
        // One budget for both streams, as the SDK keeps one per process.
        const stdout = bound(result.stdout, SDK_DEFAULTS.fileChunkBytes)
        const left =
          SDK_DEFAULTS.fileChunkBytes - encoder.encode(stdout.text).length
        const stderr = bound(result.stderr, left)
        return {
          code: result.exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: stdout.truncated || stderr.truncated,
        }
      },
    }),
    sandbox_read: tool({
      description: 'Read a UTF-8 file with bounded output',
      inputSchema: z.object({ path: z.string().max(4096) }),
      execute: async ({ path }, { abortSignal }) => {
        await awake()
        abortSignal?.throwIfAborted()
        const read = bound(
          await answered(linux.files.read(path, RUN_TIMEOUT_MS)),
          SDK_DEFAULTS.fileChunkBytes,
        )
        return read.truncated
          ? { text: read.text, truncated: true, path }
          : { text: read.text }
      },
    }),
    sandbox_write: tool({
      description: 'Write a UTF-8 file',
      inputSchema: z.object({
        path: z.string().max(4096),
        text: z.string().max(SDK_DEFAULTS.captureBytes),
      }),
      execute: async ({ path, text }, { abortSignal }) => {
        await awake()
        abortSignal?.throwIfAborted()
        await answered(linux.files.write(path, text, RUN_TIMEOUT_MS))
        return { written: true }
      },
    }),
    sandbox_snapshot: tool({
      description: 'Snapshot sandbox data',
      inputSchema: z.object({}),
      execute: async (_, { abortSignal }) => {
        abortSignal?.throwIfAborted()
        // Not woken first: an asleep machine's snapshot is copied from its
        // rows, and a running one is left asleep (Linux.snapshot()).
        const name = [...crypto.getRandomValues(new Uint8Array(6))]
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
        const wasRunning = linux.state === 'awake'
        const { id, bytes } = await linux.snapshot(
          `snap-${name}`,
          Date.now(),
          limits.snapshotsKept,
        )
        if (wasRunning) observe.slept(bytes)
        return { id }
      },
    }),
    sandbox_sleep: tool({
      description: 'Put the sandbox to sleep',
      inputSchema: z.object({}),
      execute: async (_, { abortSignal }) => {
        abortSignal?.throwIfAborted()
        const slept = await linux.sleep()
        if (slept) observe.slept(slept.bytes)
        return { id: linux.name, state: linux.state }
      },
    }),
    sandbox_wake: tool({
      description: 'Wake the sandbox',
      inputSchema: z.object({}),
      execute: async () => {
        await awake()
        return { id: linux.name, state: linux.state }
      },
    }),
  }
}

/** What `watched` reports as the model's tool calls run. */
export interface Calls {
  called(id: string, name: string, input: unknown): void
  returned(id: string, name: string, output: unknown, failed: boolean): void
  /** The machine didn't wake: the answer stops here. */
  stuck(error: MachineStuck): void
}

type Execute = NonNullable<Tool['execute']>

/** The same tools, reporting each call as it starts and as it ends. */
export function watched<T extends ToolSet>(tools: T, calls: Calls): T {
  const out: ToolSet = {}
  for (const [name, each] of Object.entries(tools)) {
    const run = each.execute as Execute | undefined
    if (!run) {
      out[name] = each
      continue
    }
    // An answer stopped (its deadline, a stuck machine) starts no more tools,
    // and a tool that finishes after it reports nothing: the page was told it ended.
    const execute: Execute = async (input, options) => {
      const stopped = () => options.abortSignal?.aborted === true
      options.abortSignal?.throwIfAborted()
      calls.called(options.toolCallId, name, input)
      try {
        const output = await run(input, options)
        if (!stopped()) calls.returned(options.toolCallId, name, output, false)
        return output
      } catch (error) {
        if (!stopped())
          calls.returned(options.toolCallId, name, String(error), true)
        if (error instanceof MachineStuck) calls.stuck(error)
        throw error
      }
    }
    out[name] = { ...each, execute } as Tool
  }
  return out as T
}
