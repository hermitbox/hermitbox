// SPDX-License-Identifier: Apache-2.0
/** Types for `usage.js`, for the tests; the page loads the JavaScript itself. */

export interface UsageSample {
  cpuSecondsTotal?: number | null
  cpuLimitMillis?: number | null
  memoryWorkingSetBytes?: number | null
  memoryBytes?: number | null
  memoryLimitBytes?: number | null
  pids?: number | null
  pidsLimit?: number | null
}

export function size(bytes: number): string
export function usageLines(sample: UsageSample): string[]
