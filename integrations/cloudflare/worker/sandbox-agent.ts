// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * The `/_hermitbox/*` agent requests a sandbox's Durable Object serves: the
 * epoch check on the sandbox token, and exec, spawn, files and ports over the
 * running container, files through `@cloudflare/sandbox` `Files` when the
 * image ships `sandbox-shim` and the no-follow shell fallback otherwise.
 *
 * This module holds no Durable Object state and doesn't start, stop or fence a
 * container; its caller passes those in (`sandbox.ts`).
 */

import type { Container } from '@cloudflare/containers'
import { Files, SandboxProtocolError } from '@cloudflare/sandbox'
import type {
  ContainerExecRequest,
  ContainerExecResult,
} from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  type ContainerFileBridge,
  handleAgentRequest,
  type ProcessRegistry,
  type SandboxFileStatInfo,
} from '../src/agent-http.ts'
import type { CloudflareContainerBootConfig } from '../src/backend.ts'
import {
  createNoFollowFallbackFiles,
  spawnContainerCommand,
  withSandboxEnv,
} from '../src/sandbox-exec.ts'

/** What an agent request needs of the sandbox's Durable Object. */
export type SandboxAgentHost = {
  current(): {
    id: string
    generation: number
    config: CloudflareContainerBootConfig
  } | null
  container(): NonNullable<Container['ctx']['container']>
  shimPresent(): Promise<boolean>
  exec(request: ContainerExecRequest): Promise<ContainerExecResult>
  /** The environment every command inherits (`HermitboxContainer.sandboxEnv`). */
  sandboxEnv(): Promise<Record<string, string> | undefined>
  atGeneration<T>(generation: number, fn: () => Promise<T>): Promise<T>
  renewActivity(): void
  registry: ProcessRegistry
}

function baseName(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function toFileKind(
  type:
    | 'file'
    | 'directory'
    | 'symlink'
    | 'blockDevice'
    | 'characterDevice'
    | 'fifo'
    | 'socket',
): SandboxFileStatInfo['kind'] {
  return type === 'file' || type === 'directory' || type === 'symlink'
    ? type
    : 'other'
}

function createContainerFileBridge(
  container: NonNullable<Container['ctx']['container']>,
  shimPresent: () => Promise<boolean>,
): ContainerFileBridge {
  const sdkFiles = new Files(container)
  const fallback = createNoFollowFallbackFiles(container)
  const viaShim = async <T>(
    shim: () => Promise<T>,
    plain: () => Promise<T>,
  ): Promise<T> => {
    if (!(await shimPresent())) return plain()
    try {
      return await shim()
    } catch (error) {
      if (!SandboxProtocolError.is(error)) throw error
      return plain()
    }
  }
  return {
    readFile: (path) =>
      viaShim(
        async () => {
          const response = await sdkFiles.readFile(path)
          return new Uint8Array(await response.arrayBuffer())
        },
        () => fallback.readFile(path),
      ),
    writeFile: (path, data) =>
      viaShim(
        () => sdkFiles.writeFile(path, data).then(() => undefined),
        () => fallback.writeFile(path, data),
      ),
    removeFile: (path) =>
      viaShim(
        () => sdkFiles.remove(path).then(() => undefined),
        () => fallback.removeFile(path),
      ),
    stat: (path) =>
      viaShim(
        async () => {
          const st = await sdkFiles.stat(path)
          return {
            name: baseName(path),
            kind: toFileKind(st.type),
            size: Number(st.size),
            modified: Math.floor(
              st.modifiedAt.getTime() / SDK_DEFAULTS.secondMs,
            ),
          }
        },
        () => fallback.stat(path),
      ),
    list: (path) =>
      viaShim(
        async () => {
          const entries = await sdkFiles.readDirectory(path)
          return entries.map((entry) => ({
            name: entry.name,
            kind: toFileKind(entry.type),
            size: 0,
            modified: 0,
          }))
        },
        () => fallback.list(path),
      ),
    mkdir: (path) =>
      viaShim(
        () => sdkFiles.mkdir(path, { recursive: true }).then(() => undefined),
        () => fallback.mkdir(path),
      ),
    move: (from, to) =>
      viaShim(
        () => sdkFiles.rename(from, to).then(() => undefined),
        () => fallback.move(from, to),
      ),
  }
}

export async function handleSandboxAgentRequest(
  request: Request,
  url: URL,
  host: SandboxAgentHost,
): Promise<Response> {
  const meta = host.current()
  const epoch = request.headers.get('x-hermitbox-epoch')
  const expectedGeneration = epoch ? Number(epoch) : Number.NaN
  if (
    !meta ||
    !Number.isInteger(expectedGeneration) ||
    expectedGeneration !== meta.generation
  ) {
    return Response.json(
      {
        error: {
          code: 'unauthorized',
          message: 'Sandbox token epoch is invalid or stale',
        },
      },
      { status: StatusCodes.UNAUTHORIZED },
    )
  }
  host.renewActivity()
  return handleAgentRequest(
    request,
    {
      exec: (req) => host.exec(req),
      spawn: async (req) => {
        const env = withSandboxEnv(await host.sandboxEnv(), req.env)
        const currentMeta = host.current()
        return spawnContainerCommand(host.container(), {
          ...req,
          env,
          cwd: req.cwd ?? currentMeta?.config.workdir ?? meta.config.workdir,
        })
      },
      files: createContainerFileBridge(host.container(), () =>
        host.shimPresent(),
      ),
      guardMutation: (fn) => host.atGeneration(expectedGeneration, fn),
      ports: async () => {
        const currentMeta = host.current()
        if (!currentMeta) {
          return []
        }
        return (currentMeta.config.ports ?? []).map((port) => ({
          port,
          slot: port,
          url: `${url.origin}/_ports/${encodeURIComponent(currentMeta.id)}/${port}`,
        }))
      },
    },
    host.registry,
  )
}
