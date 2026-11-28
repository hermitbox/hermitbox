// SPDX-License-Identifier: Apache-2.0
/** Ready checks on the native runtime images use their own loopback service, regardless of proxy settings. */
export function loopbackPreview(port: number) {
  return {
    port,
    check: ['sh', '-ec', `until wget -Y off -q -O /dev/null http://127.0.0.1:${port}/; do sleep 0.25; done`],
  }
}
