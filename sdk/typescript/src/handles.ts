// SPDX-License-Identifier: Apache-2.0
/** Sandbox and snapshot handles compose the stable raw API. State changes follow server responses and refresh is explicit. */

import { StatusCodes } from 'http-status-codes'
import { Agent, type Process, type StartOptions } from './agent.ts'
import { type Duration, seconds } from './duration.ts'
import { type FileData, Files } from './files.ts'
import type { components } from './generated/api.ts'
import { SDK_DEFAULTS } from './generated/defaults.ts'
import { KERNEL_DEFAULTS } from './generated/kernels.ts'
import { Git } from './git.ts'
import { Kernel, type KernelOptions, type KernelView } from './kernels.ts'
import { CommandStream, type RunOptions, type RunResult } from './run.ts'
import { Shell } from './shell.ts'
import { nativeTools } from './tools.ts'
import type {
  MakeRequest,
  SandboxEvent,
  SandboxMetricsHistory,
  SandboxMetricsSample,
  Sandbox as SandboxView,
  Snapshot as SnapshotView,
  Transport,
} from './transport.ts'
import { HermitboxError, ndjson } from './transport.ts'
export type SandboxOptions = Omit<MakeRequest, 'idle' | 'ttl'> & {
  repo?: string
  branch?: string
  token?: string
  wake?: boolean
  idle?: Duration
  ttl?: Duration
  idempotencyKey?: string
}
export function makeOptions(options: SandboxOptions): MakeRequest {
  const {
    idle,
    ttl,
    idempotencyKey: _,
    repo: _repo,
    branch: _branch,
    token: _token,
    wake: _wake,
    ...body
  } = options
  return {
    ...body,
    ...(idle === undefined ? {} : { idle: seconds(idle) }),
    ...(ttl === undefined ? {} : { ttl: seconds(ttl) }),
    ...(body.image && !body.entrypoint
      ? { entrypoint: [...SDK_DEFAULTS.entrypoint] }
      : {}),
  }
}
/** While a sandbox restarts, the edge answers that its agent is unavailable, or the connection to
 * it drops; control, asked for the agent's token, says its route isn't ready yet. */
function restarting(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof HermitboxError && error.code === 'not_running') ||
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof HermitboxError &&
      [
        StatusCodes.BAD_GATEWAY,
        StatusCodes.SERVICE_UNAVAILABLE,
        StatusCodes.GATEWAY_TIMEOUT,
      ].includes(error.status))
  )
}
export class Snapshot {
  #api: Transport
  constructor(
    api: Transport,
    readonly view: SnapshotView,
    private sandbox: string,
  ) {
    this.#api = api
  }
  get id() {
    return this.view.id
  }
  toJSON() {
    return this.view
  }
  /** A fork of a project made from a template comes back with its preview ready, as the
   * template's own sandbox does, unless it was made stopped. */
  async fork(
    options: Omit<SandboxOptions, 'image' | 'snapshot' | 'template'> = {},
  ) {
    const box = new Sandbox(
      this.#api,
      await this.#api.request<SandboxView>(
        `/v1/snapshots/${encodeURIComponent(this.id)}/sandboxes`,
        'POST',
        makeOptions(options),
        options.idempotencyKey ?? crypto.randomUUID(),
      ),
    )
    if (
      options.start === false ||
      !box.toJSON().templatePreview ||
      box.state !== 'running'
    )
      return box
    try {
      await box.preparePreview()
    } catch (error) {
      throw new HermitboxError(
        error instanceof HermitboxError ? error.status : 0,
        error instanceof HermitboxError ? error.code : 'template_not_ready',
        error instanceof Error ? error.message : 'Fork preview setup failed',
        {
          sandboxId: box.id,
          cause: error instanceof HermitboxError ? error.details : undefined,
        },
      )
    }
    return box
  }
  delete() {
    return this.#api.request<{ existed: boolean }>(
      `/v1/sandboxes/${encodeURIComponent(this.sandbox)}/snapshots/${encodeURIComponent(this.id)}`,
      'DELETE',
    )
  }
}
export class Sandbox {
  #agent: Agent
  #previewUrl?: string
  readonly desktop: ReturnType<typeof nativeTools>['desktop']
  readonly browser: ReturnType<typeof nativeTools>['browser']
  readonly ssh: ReturnType<typeof nativeTools>['ssh']
  readonly mounts: ReturnType<typeof nativeTools>['mounts']
  readonly files: Files
  readonly git: Git
  #api: Transport
  constructor(
    api: Transport,
    private view: SandboxView,
  ) {
    this.#api = api
    this.#agent = new Agent(api, view.id)
    const tools = nativeTools(this.#agent, api, view.id)
    this.desktop = tools.desktop
    this.browser = tools.browser
    this.ssh = tools.ssh
    this.mounts = tools.mounts
    this.git = new Git(
      (command, options) => this.run(command, options),
      (command, options) => this.spawn(command, options),
      this.isolation,
    )
    this.files = new Files(api, view.id, {
      agent: this.#agent,
      view: () => this.view,
    })
  }
  get id() {
    return this.view.id
  }
  get state() {
    return this.view.state
  }
  get isolation() {
    return this.view.isolation
  }
  /** The network policy it holds, `internet` or `none`, as last read. */
  get networkMode() {
    return this.view.network
  }
  get guarantees() {
    return this.view.guarantees
  }
  get backend() {
    return this.view.backend
  }
  get units() {
    return this.view.units
  }
  /** The labels it was made with, as last read. */
  get labels(): Readonly<Record<string, string>> {
    return this.view.labels ?? {}
  }
  get previewUrl() {
    return this.#previewUrl
  }
  /** Wait for the project's own readiness check inside its sandbox before exposing the server.
   * `timeout` shortens the wait, for a caller that goes on without a preview. */
  async preparePreview(options: { timeout?: Duration } = {}) {
    const preview = this.view.templatePreview
    if (!preview) return
    if (this.state !== 'running')
      throw new HermitboxError(
        0,
        'template_not_ready',
        'Template sandbox is not running',
        {
          sandboxId: this.id,
        },
      )
    const started = Date.now()
    const asked = Math.min(
      SDK_DEFAULTS.templateStepTimeoutSeconds,
      options.timeout === undefined
        ? SDK_DEFAULTS.templateStepTimeoutSeconds
        : seconds(options.timeout),
    )
    // A new or restarted sandbox's agent can take a while to answer, and its token with it.
    await this.answering(started + asked * SDK_DEFAULTS.secondMs)
    const limit = await this.execLimitSeconds()
    const timeout = Math.min(limit ?? asked, asked)
    // A sandbox that restarts as this runs (a snapshot, a fork's first start) cuts the check off:
    // wait for its agent and check again, within the same time.
    const deadline = started + timeout * SDK_DEFAULTS.secondMs
    for (;;) {
      await this.answering(deadline)
      let result: RunResult
      try {
        result = await this.run(preview.check, {
          timeout: Math.max(
            1,
            Math.ceil((deadline - Date.now()) / SDK_DEFAULTS.secondMs),
          ),
        })
      } catch (error) {
        if (!restarting(error) || Date.now() > deadline) throw error
        this.#agent.invalidate()
        continue
      }
      if (result.code !== 0)
        throw new HermitboxError(
          0,
          'template_not_ready',
          'The template readiness check failed',
          {
            sandboxId: this.id,
            code: result.code,
            timedOut: result.timedOut,
          },
        )
      break
    }
    this.#previewUrl = await this.expose(preview.port)
  }
  async mcpUrl() {
    const credential = await this.#agent.token()
    const url = new URL(`${credential.url.replace(/\/$/, '')}/_hermitbox/mcp`)
    url.searchParams.set('token', credential.token)
    return url.toString()
  }
  async refresh() {
    this.#agent.invalidate()
    this.view = await this.#api.request<SandboxView>(this.path())
    return this
  }
  private path(suffix = '') {
    return `/v1/sandboxes/${encodeURIComponent(this.id)}${suffix}`
  }
  /** The longest a command may run here, when the sandbox's project caps it. */
  async execLimitSeconds() {
    return (await this.#agent.token()).maxExecSeconds ?? undefined
  }
  private command(command: string | string[], options: RunOptions = {}) {
    return this.#agent.start(command, {
      cwd: this.view.workdir,
      timeout: SDK_DEFAULTS.runTimeoutSeconds,
      ...options,
    })
  }
  run(command: string | string[], options?: RunOptions) {
    return new CommandStream(this.command(command, options), false).result()
  }
  stream(command: string | string[], options?: RunOptions) {
    return new CommandStream(this.command(command, options))
  }
  spawn(command: string | string[], options?: StartOptions): Promise<Process> {
    return this.#agent.start(command, { cwd: this.view.workdir, ...options })
  }
  processes() {
    return this.#agent.processes()
  }
  killAll() {
    return this.#agent.requestV2<{ killed: string[] }>(
      '/_hermitbox/processes/kill-all',
      'POST',
    )
  }
  python(options: KernelOptions = {}) {
    return Kernel.open(this.#agent, 'python', options)
  }
  javascript(options: KernelOptions = {}) {
    return Kernel.open(this.#agent, 'javascript', options)
  }
  async kernels() {
    await this.#agent.requireKernels(KERNEL_DEFAULTS.version)
    return (
      await this.#agent.request<{ kernels: KernelView[] }>(
        '/_hermitbox/kernels',
      )
    ).kernels
  }
  async shell(options: { cwd?: string; env?: Record<string, string> } = {}) {
    const view = await this.#agent.requestV2<{ id: string }>(
      '/_hermitbox/shells',
      'POST',
      {
        cwd: this.view.workdir,
        ...options,
      },
    )
    return new Shell(this.#agent, view.id)
  }
  sync(localDir: string, remoteDir: string) {
    return this.files.sync(localDir, remoteDir)
  }
  toJSON() {
    return this.view
  }
  write(path: string, data: FileData) {
    return this.files.write(path, data)
  }
  read(path: string) {
    return this.files.read(path)
  }
  readBytes(path: string) {
    return this.files.readBytes(path)
  }
  readStream(path: string) {
    return this.files.readStream(path)
  }
  /** A snapshot of a running sandbox restarts it to copy its data whole. When this handle has
   * prepared the sandbox's preview, this returns once it serves again: its agent answers and the
   * preview passes its readiness check, as after the create or fork that prepared it. */
  async snapshot() {
    const view = await this.#api.request<SnapshotView>(
      this.path('/snapshots'),
      'POST',
    )
    if (this.state === 'running' && this.#previewUrl !== undefined) {
      this.#agent.invalidate()
      await this.preparePreview()
    }
    return new Snapshot(this.#api, view, this.id)
  }
  /** Until the sandbox's agent answers through the edge, or `deadline`. */
  private async answering(deadline: number) {
    for (;;) {
      try {
        // Each try is bounded too: a restarted agent can accept and then stall.
        const response = await this.#agent.raw(
          '/_hermitbox/health',
          'GET',
          undefined,
          {},
          AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
        )
        await response.body?.cancel()
        return
      } catch (error) {
        if (!restarting(error) || Date.now() > deadline) throw error
        await new Promise((resolve) =>
          setTimeout(resolve, SDK_DEFAULTS.secondMs / 10),
        )
      }
    }
  }
  async snapshots() {
    return (
      await this.#api.request<{ snapshots: SnapshotView[] }>(
        this.path('/snapshots'),
      )
    ).snapshots.map((view) => new Snapshot(this.#api, view, this.id))
  }
  private async action(verb: 'start' | 'stop' | 'sleep' | 'wake' | 'rest') {
    this.#agent.invalidate()
    this.view = (
      await this.#api.request<{ sandbox: SandboxView }>(
        this.path(`/${verb}`),
        'POST',
      )
    ).sandbox
    return this
  }
  sleep() {
    return this.action('sleep')
  }
  wake() {
    return this.action('wake')
  }
  stop() {
    return this.action('stop')
  }
  start() {
    return this.action('start')
  }
  terminal(options?: Parameters<Agent['terminal']>[0]) {
    return this.#agent.terminal(options)
  }
  async expose(port: number) {
    return (await this.#agent.expose(port)).url
  }
  unexpose(port: number) {
    return this.#agent.unexpose(port)
  }
  async network(mode: 'internet' | 'none') {
    this.#agent.invalidate()
    this.view = await this.#api.request<SandboxView>(
      `/v1/sandboxes/${encodeURIComponent(this.id)}/network`,
      'POST',
      { network: mode },
    )
    return this
  }
  rest() {
    return this.action('rest')
  }
  delete() {
    this.#agent.invalidate()
    return this.#api.request<{ existed: boolean }>(this.path(), 'DELETE')
  }
  async endpoints() {
    return (
      await this.#api.request<{ endpoints: SandboxView['endpoints'] }>(
        this.path('/endpoints'),
      )
    ).endpoints
  }
  /** The sandbox's log lines. Read through the public API, which reads a sandbox that isn't
   * running from its stored log, so reading never wakes it. */
  async *logs(
    options: import('./logs.ts').LogsOptions = {},
    signal?: AbortSignal,
  ): AsyncGenerator<import('./logs.ts').LogRecord> {
    if (
      options.tail !== undefined &&
      (!Number.isSafeInteger(options.tail) || options.tail < 0)
    )
      throw new TypeError('tail is a non-negative integer')
    const query = new URLSearchParams({
      follow: String(options.follow ?? false),
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(options.tail === undefined ? {} : { tail: String(options.tail) }),
    })
    for await (const line of ndjson<
      | import('./logs.ts').LogRecord
      | { error: { code: string; message: string } }
    >(
      await this.#api.raw(
        `${this.path('/logs')}?${query}`,
        'GET',
        undefined,
        undefined,
        signal,
      ),
    )) {
      if ('error' in line)
        throw new HermitboxError(0, line.error.code, line.error.message)
      yield line
    }
  }
  private async lifetime(body: {
    keepAlive?: number
    ttl?: number
    idle?: number
  }) {
    this.view = await this.#api.request<SandboxView>(
      this.path('/lifetime'),
      'POST',
      body,
    )
    return this
  }
  keepAlive(duration: Duration) {
    return this.lifetime({ keepAlive: seconds(duration) })
  }
  setTtl(duration: Duration) {
    return this.lifetime({ ttl: seconds(duration) })
  }
  setIdle(duration: Duration) {
    return this.lifetime({ idle: seconds(duration) })
  }
  why() {
    return this.#api.request<components['schemas']['SandboxExplanations']>(
      this.path('/why'),
    )
  }
  metrics(options: { since: string }): Promise<SandboxMetricsHistory>
  metrics(options?: { since?: undefined }): Promise<SandboxMetricsSample>
  metrics(options?: {
    since?: string
  }): Promise<SandboxMetricsSample | SandboxMetricsHistory>
  metrics(options: { since?: string } = {}) {
    return this.#api.request<SandboxMetricsSample | SandboxMetricsHistory>(
      this.path('/metrics') +
        (options.since
          ? `?${new URLSearchParams({ since: options.since })}`
          : ''),
    )
  }
  async *top(
    options: { since?: string; follow?: boolean; signal?: AbortSignal } = {},
  ) {
    const query = new URLSearchParams({
      follow: String(options.follow ?? true),
      ...(options.since ? { since: options.since } : {}),
    })
    yield* ndjson<SandboxMetricsSample>(
      await this.#api.raw(
        `${this.path('/metrics/stream')}?${query}`,
        'GET',
        undefined,
        undefined,
        options.signal,
      ),
    )
  }
  async waitUntil(
    state: SandboxView['state'],
    timeout: Duration = SDK_DEFAULTS.runTimeoutSeconds,
  ) {
    const deadline = Date.now() + seconds(timeout) * SDK_DEFAULTS.secondMs
    do {
      await this.refresh()
      if (this.state === state) return this
      if (this.state === 'failed')
        throw new HermitboxError(
          0,
          'sandbox_failed',
          'Sandbox entered failed state',
        )
      await new Promise((resolve) =>
        setTimeout(resolve, SDK_DEFAULTS.secondMs / 10),
      )
    } while (Date.now() < deadline)
    throw new HermitboxError(
      0,
      'wait_timeout',
      `Sandbox did not reach ${state}`,
    )
  }
  async *events(
    options:
      | { since?: string; follow?: boolean; signal?: AbortSignal }
      | string = {},
  ) {
    if (typeof options === 'string') options = { since: options }
    const query = new URLSearchParams({
      stream: 'true',
      follow: String(options.follow ?? false),
      ...(options.since ? { since: options.since } : {}),
    })
    yield* ndjson<SandboxEvent>(
      await this.#api.raw(
        `${this.path('/events')}?${query}`,
        'GET',
        undefined,
        undefined,
        options.signal,
      ),
    )
  }
}
