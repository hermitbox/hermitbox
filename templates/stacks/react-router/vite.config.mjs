// SPDX-License-Identifier: Apache-2.0
import { reactRouter } from '@react-router/dev/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [reactRouter()],
  base: `${process.env.HERMITBOX_PREVIEW_PATH || ''}/`,
})
