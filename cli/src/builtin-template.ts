// SPDX-License-Identifier: AGPL-3.0-only
/** Released language images become ordinary code templates, including their prestarted kernels. */
import type { TemplateOptions } from 'hermitbox'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { KERNEL_DEFAULTS } from '../../sdk/typescript/src/generated/kernels.ts'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'

import { builtinProject } from '../../templates/stacks/projects.ts'

/** Where each built-in template's released image lives: this prefix, its name, then the version. */
export const BUILTIN_IMAGE_REPOSITORY = 'ghcr.io/hermitbox/hermitbox-'
/** Released tool images that `template create` turns into templates by name. */
export const TOOL_TEMPLATES = [
  'desktop',
  'browser',
  'browser-kitesurf',
  'tools',
] as const
/** The tool kind each one serves: browser-kitesurf is the browser with Kitesurf added, kept out
 * of the browser image so that only a sandbox that asks for Kitesurf pulls its bytes. */
const TOOL_KINDS = {
  desktop: 'desktop',
  browser: 'browser',
  'browser-kitesurf': 'browser',
  tools: 'tools',
} as const satisfies Record<(typeof TOOL_TEMPLATES)[number], string>
/** Released interpreter images, by template name, with the kernel each prestarts. */
export const INTERPRETER_TEMPLATES = {
  'python-interpreter': 'python',
  'node-interpreter': 'javascript',
} as const
/** Every name `template create` takes besides a stack project's and `sandbox-agent`. */
export const BUILTIN_TEMPLATES = [
  ...TOOL_TEMPLATES,
  ...(Object.keys(
    INTERPRETER_TEMPLATES,
  ) as (keyof typeof INTERPRETER_TEMPLATES)[]),
] as const

export function builtinTemplate(
  name: string,
  image?: string,
): TemplateOptions | undefined {
  const project = builtinProject(name, image)
  if (project) return project
  if (name in TOOL_KINDS) {
    const kind = TOOL_KINDS[name as keyof typeof TOOL_KINDS]
    return {
      name,
      from: image ?? `${BUILTIN_IMAGE_REPOSITORY}${name}:${HERMITBOX_VERSION}`,
      isolation: 'container',
      sparePorts: 3,
      env: { [TOOL_DEFAULTS.kindEnv]: kind },
      ready:
        kind === 'desktop'
          ? 'command -v Xvfb && command -v xdotool'
          : kind === 'browser'
            ? 'node -e "require(\'/opt/hermitbox/browser/node_modules/playwright-core\')"'
            : 'command -v sshd && command -v rclone',
      start:
        kind === 'desktop'
          ? 'exec python3 /opt/hermitbox/desktop/start.py'
          : kind === 'browser'
            ? 'exec node /opt/hermitbox/browser/start.cjs'
            : 'exec sleep infinity',
    }
  }
  const language =
    name in INTERPRETER_TEMPLATES
      ? INTERPRETER_TEMPLATES[name as keyof typeof INTERPRETER_TEMPLATES]
      : undefined
  if (!language) return
  return {
    name,
    from: image ?? `${BUILTIN_IMAGE_REPOSITORY}${name}:${HERMITBOX_VERSION}`,
    isolation: 'container',
    env: { [KERNEL_DEFAULTS.prestartEnv]: language },
    ready:
      language === 'python'
        ? 'python3 -c "import ipykernel,numpy,pandas,matplotlib,scipy,sklearn,requests,PIL"'
        : 'node -e "require(\'/opt/hermitbox/node_modules/ijavascript/package.json\')"',
    start: 'exec sleep infinity',
  }
}
