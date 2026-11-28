// SPDX-License-Identifier: Apache-2.0
import { listen } from './app.mjs'

await listen(Number(process.env.PORT ?? 3000), '127.0.0.1')
