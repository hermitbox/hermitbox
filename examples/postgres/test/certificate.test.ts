/** Runs the template's certificate line and reads what it made. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const start = readFileSync(join(import.meta.dir, '../sandbox/start.sh'), 'utf8')

test('a database signs its own certificate with ECDSA P-384 and SHA-384', () => {
  const line = start
    .match(/"\$pg\/bin\/openssl" req[^\n]*\\\n[^\n]*/)?.[0]
    ?.replace('"$pg/bin/openssl"', 'openssl')
  expect(line).toBeDefined()
  const data = mkdtempSync(join(tmpdir(), 'postgres-cert-'))
  const made = Bun.spawnSync(['sh', '-c', line as string], {
    env: { ...process.env, data },
  })
  expect(made.exitCode).toBe(0)
  const read = Bun.spawnSync([
    'openssl',
    'x509',
    '-in',
    join(data, 'server.crt'),
    '-noout',
    '-text',
  ])
  const text = read.stdout.toString()
  expect(text).toContain('NIST CURVE: P-384')
  expect(text).toContain('Signature Algorithm: ecdsa-with-SHA384')
})
