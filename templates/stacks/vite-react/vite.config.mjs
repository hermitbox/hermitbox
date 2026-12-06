// SPDX-License-Identifier: Apache-2.0
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({ plugins: [react()], base: `${process.env.HERMITBOX_PREVIEW_PATH || ''}/` })
