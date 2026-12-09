// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The template every visitor's database is made from: `sandbox/`'s four scripts, built on
 * `alpine:3.22` once per Hermitbox host by `scripts/template.ts`. The Worker makes each database
 * from it by name; it never builds it.
 */
import type { TemplateOptions } from 'hermitbox'
import hold from '../sandbox/hold.sh' with { type: 'text' }
import identity from '../sandbox/identity.sh' with { type: 'text' }
import install from '../sandbox/install.sh' with { type: 'text' }
import start from '../sandbox/start.sh' with { type: 'text' }
import { TEMPLATE } from './sandbox.ts'

/** Where the scripts live in each sandbox's data directory. */
const SCRIPTS = '.hermitbox-postgres'

export function templateOptions(): TemplateOptions {
  return {
    name: TEMPLATE,
    from: 'alpine:3.22',
    files: {
      [`${SCRIPTS}/hold.sh`]: hold,
      [`${SCRIPTS}/identity.sh`]: identity,
      [`${SCRIPTS}/install.sh`]: install,
      [`${SCRIPTS}/start.sh`]: start,
    },
    run: [`sh /data/${SCRIPTS}/install.sh`],
    start: `exec sh /data/${SCRIPTS}/start.sh`,
  }
}
