// SPDX-License-Identifier: AGPL-3.0-only
/** Released language images become ordinary code templates, including their prestarted kernels. */
import type { TemplateOptions } from 'hermitbox'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { KERNEL_DEFAULTS } from '../../sdk/typescript/src/generated/kernels.ts'
import { TOOL_DEFAULTS } from '../../sdk/typescript/src/generated/tools.ts'

import { builtinProject } from '../../templates/stacks/projects.ts'

export function builtinTemplate(
  name: string,
  image?: string,
): TemplateOptions | undefined {
  const project = builtinProject(name, image)
  if (project) return project
  if (['desktop', 'browser', 'tools'].includes(name))
    return {
      name,
      from: image ?? `ghcr.io/hermitbox/hermitbox-${name}:${HERMITBOX_VERSION}`,
      isolation: 'container',
      sparePorts: 3,
      env: { [TOOL_DEFAULTS.kindEnv]: name },
      ready:
        name === 'desktop'
          ? 'command -v Xvfb && command -v xdotool'
          : name === 'browser'
            ? 'node -e "require(\'/opt/hermitbox/browser/node_modules/playwright-core\')"'
            : 'command -v sshd && command -v rclone',
      start:
        name === 'desktop'
          ? 'exec python3 /opt/hermitbox/desktop/start.py'
          : name === 'browser'
            ? 'exec node /opt/hermitbox/browser/start.cjs'
            : 'exec sleep infinity',
    }
  const language =
    name === 'python-interpreter'
      ? 'python'
      : name === 'node-interpreter'
        ? 'javascript'
        : undefined
  if (!language) return
  return {
    name,
    from: image ?? `ghcr.io/hermitbox/hermitbox-${name}:${HERMITBOX_VERSION}`,
    isolation: 'container',
    env: { [KERNEL_DEFAULTS.prestartEnv]: language },
    ready:
      language === 'python'
        ? 'python3 -c "import ipykernel,numpy,pandas,matplotlib,scipy,sklearn,requests,PIL"'
        : 'node -e "require(\'/opt/hermitbox/node_modules/ijavascript/package.json\')"',
    start: 'exec sleep infinity',
  }
}
