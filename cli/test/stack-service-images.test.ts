// SPDX-License-Identifier: AGPL-3.0-only
/** Reusing a supported image for an imported project does not require catalog-specific project files. */
import { expect, test } from 'bun:test'
import images from '../../templates/stacks/native/images.json'
import { composeStackService } from '../../templates/stacks/services/compose.ts'

test('a desktop image supplies the service updater its trust roots even in an unrelated project', () => {
  const source = {
    name: 'my-desktop',
    from: images.desktop,
    env: {},
    files: {},
    run: [],
    start: 'sh app.sh',
  }
  const composed = composeStackService(source, 'postgres')
  if (!composed)
    throw new Error('Missing service on the supported desktop image')
  const files: Record<string, string> = composed.plan.files
  const cert = files['.hermitbox/services/certificate-path']
    .trim()
    .replace('/data/', '')
  expect(cert).toStartWith('.hermitbox/services/')
  expect(files[cert]).toContain('-----BEGIN CERTIFICATE-----')
  expect(
    composeStackService({ ...source, from: 'other:local' }, 'redis'),
  ).toBeUndefined()
})
