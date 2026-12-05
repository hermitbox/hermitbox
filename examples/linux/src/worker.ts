// SPDX-License-Identifier: Apache-2.0
/** The Worker's entry: `snapshots.ts` with Workers' own streams and fetch. */
import { type Env, handle, type Platform } from './snapshots.ts'

interface WorkersGlobals {
  FixedLengthStream: new (
    length: number,
  ) => TransformStream<Uint8Array, Uint8Array>
}

const workers: Platform = {
  fixedLength: (length) =>
    new (globalThis as unknown as WorkersGlobals).FixedLengthStream(length),
  fetch: (input, init) => fetch(input, init),
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env, workers),
}
