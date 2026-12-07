// SPDX-License-Identifier: Apache-2.0
/** Local code-template builds use ordinary sandbox files, commands and snapshots. Source
 * paths stay on the caller; durable versions store only a prepared snapshot and plan text. */

import { SDK_DEFAULTS } from './generated/defaults.ts'
import type { Sandbox, SandboxOptions } from './handles.ts'
import type { RunResult } from './run.ts'
import type { Transport } from './transport.ts'
import { HermitboxError } from './transport.ts'

/** A failed build step, saying how it ended: its stderr alone can hold only warnings. */
function failed(result: RunResult) {
  const ended = result.timedOut
    ? `timed out after ${result.durationMs} ms`
    : result.code === null
      ? 'ended by a signal'
      : `exit ${result.code}`
  return new HermitboxError(
    0,
    'template_failed',
    `Template command failed (${ended}): ${result.stderr}`,
  )
}
export type TemplateOptions = {
  name: string
  from?: string
  isolation?: SandboxOptions['isolation']
  units?: SandboxOptions['units']
  user?: SandboxOptions['user']
  require?: SandboxOptions['require']
  files?: Record<string, string>
  preview?: { port: number; check: string[] }
  copy?: [string, string][]
  run?: string[]
  sparePorts?: number
  env?: Record<string, string>
  workdir?: string
  ready?: string
  start?: string
}
export type TemplateView = {
  id: string
  name: string
  version: number
  snapshot: string
  start?: string
}
export class Template {
  constructor(
    readonly view: TemplateView,
    private build: () => Promise<Template>,
  ) {}
  get id() {
    return this.view.id
  }
  get name() {
    return this.view.name
  }
  get version() {
    return this.view.version
  }
  rebuild() {
    return this.build()
  }
}
export async function prepareTemplate(box: Sandbox, options: TemplateOptions) {
  for (const [path, contents] of Object.entries(options.files ?? {})) {
    const slash = path.lastIndexOf('/')
    if (slash > 0) await box.files.mkdir(path.slice(0, slash))
    await box.write(path, contents)
  }
  for (const [local, remote] of options.copy ?? []) {
    const { lstat } = await import('node:fs/promises')
    if ((await lstat(local)).isDirectory())
      await box.files.uploadDir(local, remote)
    else await box.files.upload(local, remote)
  }
  // A project's cap on a command's time holds for build steps too: the agent refuses past it.
  const limit = await box.execLimitSeconds()
  const timeout = Math.min(
    SDK_DEFAULTS.templateStepTimeoutSeconds,
    limit ?? SDK_DEFAULTS.templateStepTimeoutSeconds,
  )
  for (const command of [
    ...(options.run ?? []),
    ...(options.ready ? [options.ready] : []),
  ]) {
    const result = await box.run(command, { timeout })
    if (result.code !== 0) throw failed(result)
  }
}
/** The label on a template build's sandbox, valued with that build's own id. */
export const BUILD_LABEL = 'hermitbox-template-build'

/** Deletes whatever sandbox a failed build's create left, found by its label. */
async function forgetBuild(http: Transport, labels: Record<string, string>) {
  const query = new URLSearchParams({ labels: JSON.stringify(labels) })
  const { sandboxes } = await http.request<{ sandboxes: { id: string }[] }>(
    `/v1/sandboxes?${query}`,
  )
  for (const left of sandboxes)
    await http.request(`/v1/sandboxes/${encodeURIComponent(left.id)}`, 'DELETE')
}

export async function buildTemplate(
  http: Transport,
  create: (options: SandboxOptions) => Promise<Sandbox>,
  options: TemplateOptions,
): Promise<Template> {
  // The build's sandbox carries a label of its own: a create the node refused leaves a failed
  // record whose id never reached here, and the label finds it to delete.
  const labels = { [BUILD_LABEL]: crypto.randomUUID() }
  let box: Sandbox
  try {
    box = await create({
      image: options.from,
      isolation: options.isolation,
      units: options.units,
      user: options.user,
      require: options.require,
      env: options.env,
      sparePorts: options.sparePorts,
      workdir: options.workdir,
      labels,
    })
  } catch (error) {
    await forgetBuild(http, labels).catch(() => {})
    throw error
  }
  let registered = false
  try {
    await prepareTemplate(box, options)
    const snapshot = await box.snapshot()
    await box.stop()
    const { copy: _, files: _files, preview, ...plan } = options
    const view = await http.request<TemplateView>(
      `/v1/templates/${encodeURIComponent(options.name)}/versions`,
      'POST',
      { snapshot: snapshot.id, start: options.start, preview, plan },
    )
    registered = true
    return new Template(view, () => buildTemplate(http, create, options))
  } finally {
    if (!registered) await box.delete()
  }
}
