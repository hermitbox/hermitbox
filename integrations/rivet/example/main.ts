// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

import { Hermitbox } from 'hermitbox'
import { setup } from 'rivetkit'
import { sandboxActor } from '../src/index.ts'

const baseUrl = process.env.HERMITBOX_API_URL,
  apiKey = process.env.HERMITBOX_API_KEY
if (!baseUrl || !apiKey)
  throw new Error(
    'Set HERMITBOX_API_URL and HERMITBOX_API_KEY on the actor server',
  )
export const registry = setup({
  use: {
    codingAgent: sandboxActor(new Hermitbox({ url: baseUrl, key: apiKey })),
  },
  startEngine: true,
  startServices: false,
  httpHost: '127.0.0.1',
  ...(process.env.RIVET_HTTP_PORT
    ? { httpPort: Number(process.env.RIVET_HTTP_PORT) }
    : {}),
  ...(process.env.RIVET_ENGINE_PORT
    ? { enginePort: Number(process.env.RIVET_ENGINE_PORT) }
    : {}),
})
if (import.meta.main) registry.start()
