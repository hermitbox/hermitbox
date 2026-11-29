// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Fleet flow regression suites over Postgres and node doubles. */

import { describe } from 'bun:test'
import { registerFlows1 } from './flow-checks-1.ts'
import { registerFlows2 } from './flow-checks-2.ts'
import { flowContext } from './flow-context.ts'
import { hasDatabase } from './nodes.ts'

describe.skipIf(!hasDatabase)(
  'FleetRuntime flows, with hermitboxd in memory',
  () => {
    const ctx = flowContext()
    registerFlows1(ctx)
    registerFlows2(ctx)
  },
)
