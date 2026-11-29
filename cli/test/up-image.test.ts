// SPDX-License-Identifier: AGPL-3.0-only
/** Host image installation arguments remain separate from the ordinary process proof. */
import { expect, test } from 'bun:test'
import { imageChoice, imageUnit } from '../src/up-image.ts'

test('image references cannot add commands or unit directives', () => {
  expect(
    imageChoice(['--image', 'localhost:5000/hermitbox:dev']).reference,
  ).toBe('localhost:5000/hermitbox:dev')
  for (const value of [
    'name\nExecStart=bad',
    'hermitbox;bad',
    'hermitbox --privileged',
  ])
    expect(() => imageChoice(['--image', value])).toThrow(
      'Invalid image reference',
    )
  const unit = imageUnit('hermitbox:test')
  expect(unit).toContain('--env-file /etc/hermitbox/image.env')
  expect(unit).toContain(
    'source=/var/lib/hermitbox-image,target=/var/lib/hermitbox-image',
  )
  expect(unit).toContain('--cap-add NET_ADMIN')
  expect(unit).not.toContain('--privileged')
})
