// SPDX-License-Identifier: AGPL-3.0-only
/** A fork serves a real Jupyter notebook through the preview after its interactive login. */
import { test } from 'bun:test'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { notebookSession } from './jupyter-session.ts'
import { withStackDeployment } from './stack-deployment.ts'

test(
  'JupyterLab protects and serves the fork notebook',
  async () => {
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const box = await c.sdk.sandbox({ template: 'jupyter' })
        if (!box.previewUrl) throw new Error('Missing JupyterLab preview')
        const token = await box.read('.hermitbox/jupyter/access-token')
        const mount = `/sandboxes/${box.id}/ports/8000`
        for (const url of [
          new URL(box.previewUrl),
          new URL(`${mount}/`, c.origin),
        ])
          await notebookSession(c.origin, url, mount, token)
      },
    )
  },
  12 * MINUTE_MS,
)
