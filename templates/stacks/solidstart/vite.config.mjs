// SPDX-License-Identifier: Apache-2.0
import { solidStart } from '@solidjs/start/config'
import { nitro } from 'nitro/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  base: `${process.env.HERMITBOX_PREVIEW_PATH || ''}/`,
  plugins: [solidStart(), nitro({ preset: 'node-server' })],
})
