// SPDX-License-Identifier: AGPL-3.0-only
/** A list a command returns, as a table for a person at a terminal: sandboxes, templates, nodes,
 * keys, projects. Its columns are the record's own fields, the ones a person scans first, and
 * state words take the design system's status colours. Anything that is not a list of records,
 * and any output that is not a terminal, stays the JSON the command always printed. */
import { paint, type Style, type Tone } from './brand.ts'

/** The fields a person looks for first, in the order they read them. */
const FIRST = [
  'id',
  'name',
  'state',
  'health',
  'isolation',
  'tier',
  'project',
  'region',
  'image',
  'createdAt',
  'expiresAt',
]
/** How many columns a table shows at most. */
const COLUMNS = 6
/** Status words in the design system's colours: running in coral, sleeping in glass, a failure
 * in danger, every other state muted. */
const STATE_TONE: Record<string, Tone> = {
  running: 'prompt',
  healthy: 'ok',
  sleeping: 'ok',
  failed: 'error',
  unhealthy: 'error',
}

type Row = Record<string, unknown>
const scalar = (value: unknown) =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value)
/** A control character escaped as JSON escapes it, so a record's text never reaches the terminal
 * as a sequence it acts on (clearing the screen, moving the cursor) and keeps its width. */
const escaped = (text: string) =>
  text.replace(/\p{Cc}/gu, (control) => JSON.stringify(control).slice(1, -1))
const shown = (value: unknown) =>
  value === null || value === undefined
    ? '–'
    : escaped(
        // Postgres timestamps read to the minute.
        String(value).replace(
          /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}):\d{2}(\.\d+)?(\+00|Z)?$/,
          '$1 $2',
        ),
      )

/** The records of a command's result, when it is a list of them or wraps exactly one. */
function records(result: unknown, noun: string): [string, Row[]] | undefined {
  const rows = (value: unknown) =>
    Array.isArray(value) &&
    value.every((row) => row && typeof row === 'object' && !Array.isArray(row))
      ? (value as Row[])
      : undefined
  const direct = rows(result)
  if (direct) return [noun, direct]
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const entries = Object.entries(result)
    if (entries.length === 1) {
      const [name, value] = entries[0] as [string, unknown]
      const wrapped = rows(value)
      if (wrapped) return [name, wrapped]
    }
  }
  return undefined
}

/** The result as table lines for `style`, or nothing when it is not a list of records. */
export function tableLines(result: unknown, style: Style, noun = 'records') {
  const found = records(result, noun)
  if (!found) return undefined
  const [name, rows] = found
  if (!rows.length) return [`  ${paint(style, 'muted', `No ${name}`)}`]
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
    (key) => rows.every((row) => scalar(row[key] ?? null)),
  )
  let columns = [
    ...FIRST.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !FIRST.includes(key)),
  ].slice(0, COLUMNS)
  if (!columns.length) return undefined
  // Each column's width, measured once over every row.
  const widths = new Map(
    columns.map((key) => [
      key,
      rows.reduce(
        (most, row) => Math.max(most, shown(row[key]).length),
        key.length,
      ),
    ]),
  )
  const width = (key: string) => widths.get(key) ?? key.length
  // Columns that do not fit the terminal go, from the last.
  while (
    columns.length > 1 &&
    columns.reduce((sum, key) => sum + width(key) + 2, 2) > style.width
  )
    columns = columns.slice(0, -1)
  const cell = (key: string, text: string, tone?: Tone) =>
    paint(style, tone, text.padEnd(width(key)))
  return [
    `  ${columns.map((key) => cell(key, key.toUpperCase(), 'muted')).join('  ')}`.trimEnd(),
    ...rows.map((row) =>
      `  ${columns
        .map((key) => {
          const text = shown(row[key])
          return cell(
            key,
            text,
            key === 'state' || key === 'health'
              ? (STATE_TONE[text] ?? 'muted')
              : undefined,
          )
        })
        .join('  ')}`.trimEnd(),
    ),
    `  ${paint(style, 'muted', `${name}: ${rows.length} · piped, every field prints as JSON`)}`,
  ]
}
