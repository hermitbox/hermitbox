// SPDX-License-Identifier: Apache-2.0
import { listen } from './app.mjs'
import { initialize, read } from './store.mjs'

await initialize()
await listen(read, Number(process.env.PORT ?? 3000), '127.0.0.1')
