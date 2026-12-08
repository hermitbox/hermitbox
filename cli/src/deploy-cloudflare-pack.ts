// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Packs `deploy/platforms/cloudflare/` into the CLI at bundle time via Bun's
 * macro import (`with { type: 'macro' }`), so compiled `hermitbox` binaries
 * stage and deploy the standalone Cloudflare Worker without a source checkout.
 *
 * Not for staging files on disk or running Wrangler (`deploy-cloudflare.ts`).
 */

import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type CloudflareTemplateFile = {
  path: string
  text: string
}

export const CLOUDFLARE_TEMPLATE_FILES = [
  'package.json',
  'bun.lock',
  'package-lock.json',
  'wrangler.jsonc',
  'generated/worker.mjs',
  'Dockerfile',
] as const

function assertNotSymlink(target: string, label: string) {
  if (lstatSync(target).isSymbolicLink()) {
    throw new Error(`Cloudflare template path is a symbolic link: ${label}`)
  }
}

export function packCloudflareTemplate(
  directory = new URL('../../deploy/platforms/cloudflare/', import.meta.url)
    .pathname,
): CloudflareTemplateFile[] {
  assertNotSymlink(directory, 'deploy/platforms/cloudflare')
  return CLOUDFLARE_TEMPLATE_FILES.map((path) => {
    let current = directory
    for (const part of path.split('/')) {
      current = join(current, part)
      assertNotSymlink(current, `deploy/platforms/cloudflare/${path}`)
    }
    return {
      path,
      text: readFileSync(current, 'utf8'),
    }
  })
}
