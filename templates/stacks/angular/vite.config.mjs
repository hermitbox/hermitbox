// SPDX-License-Identifier: Apache-2.0
import angular from '@analogjs/vite-plugin-angular'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [angular()],
  resolve: { mainFields: ['module'] },
  base: `${process.env.HERMITBOX_PREVIEW_PATH || ''}/`,
})
