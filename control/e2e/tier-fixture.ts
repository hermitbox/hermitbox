// SPDX-License-Identifier: AGPL-3.0-only
/** Equivalent software fixtures; all agent assertions and SDK transports remain shared. */
export function webCommand(): string[] {
  return ['wasm', 'process'].includes(
    process.env.HERMITBOX_TEST_TIER ?? 'container',
  )
    ? [
        'node',
        '-e',
        "require('node:http').createServer((req,res)=>res.end(require('node:fs').readFileSync('/data/index.html'))).listen(3000,'0.0.0.0')",
      ]
    : ['httpd', '-f', '-p', '3000', '-h', '/data']
}
