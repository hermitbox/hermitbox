// SPDX-License-Identifier: AGPL-3.0-only
/** Built-in template creation delegates preparation and per-node warming to the public API. */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  SANDBOX_AGENT_TEMPLATE,
  sandboxAgentTemplate,
} from '../../integrations/rivet/src/template.ts'
import { builtinTemplate } from './builtin-template.ts'
import { TEMPLATE_FROM_FLAGS, templateFrom } from './repo-template.ts'

export { inferRepository } from './repo-inference.ts'

import { flags, publicClient, publicTransport } from './sandbox.ts'

/** The verbs `template` answers, and the flags each reads. */
export const TEMPLATE_VERBS = ['ls', 'create', 'build', 'from'] as const
export const TEMPLATE_FLAGS = {
  create: ['--image'],
  build: ['-f'],
  from: TEMPLATE_FROM_FLAGS,
} as const
const flag = flags(Object.values(TEMPLATE_FLAGS).flat())

export async function template(args: string[]) {
  if (args[0] === 'from') return templateFrom(args.slice(1))
  if (args[0] === 'build') {
    const path = flag.value(args, '-f')
    if (!path) throw new Error('Usage: hermitbox template build -f <file>')
    const module = await import(pathToFileURL(resolve(path)).href)
    return publicClient().template(module.default)
  }
  if (args[0] === 'ls') return publicTransport().request('/v1/templates')
  const builtin = builtinTemplate(args[1] ?? '', flag.value(args, '--image'))
  if (args[0] === 'create' && builtin) return publicClient().template(builtin)
  if (args[0] !== 'create' || args[1] !== SANDBOX_AGENT_TEMPLATE)
    throw new Error(
      'Usage: hermitbox template create <name> [--image <image>] | ls | build -f <file> | from <repo> [options]',
    )
  const result = await publicTransport().request<{
    id: string
    copies: { ready: boolean }[]
  }>('/v1/templates', 'POST', {
    name: SANDBOX_AGENT_TEMPLATE,
    spec: sandboxAgentTemplate(flag.value(args, '--image')),
  })
  if (!result.copies.length || result.copies.some((copy) => !copy.ready))
    throw new Error(
      'Template is registered but not warm on every node; inspect hermitbox template ls',
    )
  return result
}
