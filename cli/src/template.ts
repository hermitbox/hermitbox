// SPDX-License-Identifier: AGPL-3.0-only
/** Built-in template creation delegates preparation and per-node warming to the public API. */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  SANDBOX_AGENT_TEMPLATE,
  sandboxAgentTemplate,
} from '../../integrations/rivet/src/template.ts'
import { builtinTemplate } from './builtin-template.ts'
import { templateFrom } from './repo-template.ts'

export { inferRepository } from './repo-inference.ts'

import { option, publicClient, publicTransport } from './sandbox.ts'

export async function template(args: string[]) {
  if (args[0] === 'from') return templateFrom(args.slice(1))
  if (args[0] === 'build') {
    const path = option(args, '-f')
    if (!path) throw new Error('template build -f hermitbox.template.ts')
    const module = await import(pathToFileURL(resolve(path)).href)
    return publicClient().template(module.default)
  }
  if (args[0] === 'ls') return publicTransport().request('/v1/templates')
  const builtin = builtinTemplate(args[1] ?? '', option(args, '--image'))
  if (args[0] === 'create' && builtin) return publicClient().template(builtin)
  if (args[0] !== 'create' || args[1] !== SANDBOX_AGENT_TEMPLATE)
    throw new Error(
      'usage: hermitbox template create sandbox-agent [--image reference] | template ls',
    )
  const result = await publicTransport().request<{
    id: string
    copies: { ready: boolean }[]
  }>('/v1/templates', 'POST', {
    name: SANDBOX_AGENT_TEMPLATE,
    spec: sandboxAgentTemplate(option(args, '--image')),
  })
  if (!result.copies.length || result.copies.some((copy) => !copy.ready))
    throw new Error(
      'Template is registered but not warm on every node; inspect hermitbox template ls',
    )
  return result
}
