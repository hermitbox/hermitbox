// SPDX-License-Identifier: AGPL-3.0-only
/** Inject a failed preview and failed teardown into the catalog acceptance test's own Bun process. */
import { mock } from 'bun:test'

mock.module('../e2e/agent-context.ts', () => ({
  agentDeployment: async () => ({
    sdk: {
      sandbox: async () => ({
        get previewUrl() {
          throw new Error('Fixture preview failed')
        },
        async delete() {
          throw new Error('Fixture sandbox API unavailable')
        },
      }),
    },
    async close() {
      throw new Error('Fixture deployment cleanup failed')
    },
  }),
}))
