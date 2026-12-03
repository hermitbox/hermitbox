// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** The image allowlist a server install gives its node when `--allow-image` names nothing, and
 * how a later run of the server preset (its upgrade) moves that default to the new release's.
 * It never touches a list the operator chose or changed; the node's policy is in hermitboxd. */
import { existsSync, readFileSync } from 'node:fs'
import codingImages from '../../templates/coding-agents/images.json'
import nativeImages from '../../templates/stacks/native/images.json'
import vmImages from '../../templates/vm-tools/image-inputs.json'
import {
  BUILTIN_IMAGE_REPOSITORY,
  BUILTIN_TEMPLATES,
} from './builtin-template.ts'
import { writeChanged } from './up-files.ts'

/** The node configuration `hermitboxd join` writes, and where the preset records the default it gave. */
const NODE_CONFIG = '/etc/hermitboxd/hermitboxd.toml'
const DEFAULTS_RECORD = '/etc/hermitbox/node-images.json'
const ALLOWED_LINE = /^allowed_images = .*$/m

/** The alpine and node prefixes, the release's built-in template images (`template create
 * python-interpreter`, `browser`, …) by their repositories, and, when the install carries the
 * release's VM descriptor, exactly the images that VM bundle is proven with, each by its full
 * digest reference, which admits that digest and no other. */
export function defaultAllowedImages(vmDescriptor: boolean) {
  return [
    'alpine:',
    'node:',
    ...BUILTIN_TEMPLATES.map((name) => `${BUILTIN_IMAGE_REPOSITORY}${name}:`),
    ...Object.values(codingImages),
    ...Object.values(nativeImages),
    ...(vmDescriptor ? vmImages.map((image) => image.reference) : []),
  ]
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index])

/** The node configuration with `previous` replaced by `next`, or undefined when it does not
 * hold exactly `previous` as its allowlist: an operator's own list is never rewritten. */
export function replaceDefaultImages(
  text: string,
  previous: readonly string[],
  next: readonly string[],
) {
  const allowed = (
    Bun.TOML.parse(text) as { workloads?: { allowed_images?: unknown } }
  ).workloads?.allowed_images
  if (
    !Array.isArray(allowed) ||
    !same(allowed, previous) ||
    same(previous, next)
  )
    return undefined
  if ((text.match(new RegExp(ALLOWED_LINE.source, 'gm')) ?? []).length !== 1)
    return undefined
  const replaced = text.replace(
    ALLOWED_LINE,
    `allowed_images = ${JSON.stringify(next)}`,
  )
  const written = (
    Bun.TOML.parse(replaced) as { workloads?: { allowed_images?: unknown } }
  ).workloads
  if (
    !Array.isArray(written?.allowed_images) ||
    !same(written.allowed_images, next)
  )
    throw new Error('The node allowlist could not be rewritten exactly')
  return replaced
}

/** Records the default this install gave `hermitboxd join`, so a later run can tell it from the
 * operator's own list. An install with `--allow-image` records nothing. */
export function recordDefaultImages(
  images: readonly string[],
  record = DEFAULTS_RECORD,
) {
  writeChanged(record, `${JSON.stringify({ defaults: images })}\n`, 0o600)
}

/** On a later run of the server preset: moves a node still holding exactly the recorded default
 * to this release's default. Says whether the node's configuration changed. */
export function refreshDefaultImages(
  next: readonly string[],
  config = NODE_CONFIG,
  record = DEFAULTS_RECORD,
) {
  if (!existsSync(record) || !existsSync(config)) return false
  const previous = (
    JSON.parse(readFileSync(record, 'utf8')) as { defaults?: unknown }
  ).defaults
  if (
    !Array.isArray(previous) ||
    !previous.every((entry) => typeof entry === 'string')
  )
    return false
  const replaced = replaceDefaultImages(
    readFileSync(config, 'utf8'),
    previous,
    next,
  )
  if (replaced === undefined) return false
  writeChanged(config, replaced, 0o644)
  recordDefaultImages(next, record)
  return true
}

const WORKLOADS_SECTION =
  /^[ \t]*\[[ \t]*workloads[ \t]*\][ \t]*(?:#[^\r\n]*)?\r?$/m

/** The node configuration with `workloads.agent_public_origin` added when absent, or undefined
 * when it is already set or the section is ambiguous: an operator's own value is never rewritten. */
export function insertAgentPublicOrigin(text: string, origin: string) {
  const workloads = (
    Bun.TOML.parse(text) as { workloads?: { agent_public_origin?: unknown } }
  ).workloads
  if (workloads?.agent_public_origin !== undefined) return undefined
  const line = `agent_public_origin = ${JSON.stringify(origin)}`
  const headers = text.match(new RegExp(WORKLOADS_SECTION.source, 'gm')) ?? []
  if (headers.length > 1) return undefined
  // Decline to append a second `[workloads]` header when the table already exists (for example,
  // via dotted keys or a header form not matched above), which Rust's TOML parser would reject.
  if (workloads !== undefined && headers.length === 0) return undefined
  const updated =
    headers.length === 1
      ? text.replace(WORKLOADS_SECTION, (header) => `${header}\n${line}`)
      : `${text.endsWith('\n') ? text : `${text}\n`}\n[workloads]\n${line}\n`
  const written = (
    Bun.TOML.parse(updated) as { workloads?: { agent_public_origin?: unknown } }
  ).workloads
  if (written?.agent_public_origin !== origin)
    throw new Error('The node agent_public_origin could not be written exactly')
  return updated
}

/** The server preset's exposed port URLs: the path alias on its own public origin
 * (`<origin>/sandboxes/<id>/ports/<port>`), with or without a domain. It installs no wildcard
 * certificate or DNS for `<id>-<port>.<domain>` subdomains, so those would answer nothing; the
 * alias rides on the API's own certificate and A record. */
export function serverAgentPublicOrigin(publicUrl: string | undefined) {
  return publicUrl
}

/** On a repeat run of the server preset: sets `workloads.agent_public_origin` when absent so an
 * existing server node exposes ports on its path alias instead of `<id>-<port>.<domain>`. */
export function ensureAgentPublicOrigin(origin: string, config = NODE_CONFIG) {
  if (!existsSync(config)) return false
  const updated = insertAgentPublicOrigin(readFileSync(config, 'utf8'), origin)
  if (updated === undefined) return false
  writeChanged(config, updated, 0o644)
  return true
}
