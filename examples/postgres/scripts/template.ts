// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Builds the databases' template on a Hermitbox host, once (and again to take a new PostgreSQL):
 * `HERMITBOX_API_URL=… HERMITBOX_API_KEY=… bun scripts/template.ts`. It takes about a minute,
 * most of it the download.
 */
import { Hermitbox } from 'hermitbox'
import { templateOptions } from '../src/template.ts'

const hb = new Hermitbox()
const started = Date.now()
const template = await hb.template(templateOptions())
console.log(
  `Built ${template.name} version ${template.version} in ${((Date.now() - started) / 1000).toFixed(1)} s`,
)
