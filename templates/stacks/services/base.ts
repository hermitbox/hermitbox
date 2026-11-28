// SPDX-License-Identifier: Apache-2.0
/** Fields the service installer and entrypoint extend on an existing project. */
export interface ServiceProject {
  name: string
  env: Record<string, string>
  files: Record<string, string>
  run: string[]
  start: string
}
