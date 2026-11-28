// SPDX-License-Identifier: Apache-2.0
/** Select an authenticated process-tools archive for each supported stack architecture. */
import armInputs from '../process-tools/artifacts-aarch64.json'
import x64Inputs from '../process-tools/artifacts.json'

export function stackArchive(name: string) {
  return Object.fromEntries(
    Object.entries({ x64: x64Inputs, arm64: armInputs }).map(([arch, artifacts]) => {
      const artifact = artifacts.find((entry) => entry.name === name)
      if (!artifact) throw new Error(`Missing ${name} archive for ${arch}`)
      return [arch, { url: artifact.url, sha256: artifact.sha256 }]
    }),
  )
}
