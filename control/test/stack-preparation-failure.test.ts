// SPDX-License-Identifier: AGPL-3.0-only
/** A failed stack preparation step says how it ended and its first error line. */
import { expect, test } from 'bun:test'
import { preparationFailure } from '../src/stack-templates.ts'

const result = { exitCode: 1, timedOut: false, stdout: '', stderr: '' }

test('a failed step quotes its first error line, standard error first', () => {
  const failure = preparationFailure(
    {
      ...result,
      stdout: '[INFO] Building demo\n',
      stderr: [
        'Downloading pom',
        '[ERROR] Non-resolvable import POM: Could not transfer artifact',
        '[ERROR] ',
        '[ERROR] [Help 2] http://cwiki.apache.org/confluence/display/MAVEN/UnresolvableModelException',
        '',
      ].join('\n'),
    },
    600,
  )
  expect(failure.code).toBe('not_running')
  expect(failure.message).toBe(
    'The stack preparation command exited 1: [ERROR] Non-resolvable import POM: Could not transfer artifact',
  )
  expect(
    preparationFailure({ ...result, stdout: 'only stdout\n' }, 600).message,
  ).toBe('The stack preparation command exited 1: only stdout')
})

test('a timeout says so, and silence quotes nothing', () => {
  expect(
    preparationFailure({ ...result, exitCode: null, timedOut: true }, 600)
      .message,
  ).toBe('The stack preparation command timed out after 600s')
  const long = preparationFailure({ ...result, stderr: 'x'.repeat(900) }, 1)
  expect(long.message.length).toBeLessThan(400)
})
