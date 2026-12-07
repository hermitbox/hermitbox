// SPDX-License-Identifier: Apache-2.0
/** How the page writes sizes and a sandbox's usage sample. A module of its own, so the tests
 * run the same lines the page prints. */

/** A size in KiB below a MiB, so a snapshot of a few files does not read as 0.0 MiB. */
export function size(bytes) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** `hermitbox stats`'s lines for a usage sample: CPU, memory and processes against the limits,
 * `-` for a value the host didn't report. */
export function usageLines(m) {
  const value = (number, show) => (number == null ? '-' : show(number))
  return [
    `  cpu     ${value(m.cpuSecondsTotal, (n) => `${n.toFixed(2)} s`)} used, limit ${value(m.cpuLimitMillis, (n) => `${n / 1000} cpu`)}`,
    `  memory  ${value(m.memoryWorkingSetBytes ?? m.memoryBytes, size)} of ${value(m.memoryLimitBytes, size)}`,
    `  pids    ${value(m.pids, String)} of ${value(m.pidsLimit, String)}`,
  ]
}
