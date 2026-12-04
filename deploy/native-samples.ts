// SPDX-License-Identifier: AGPL-3.0-only
/** The installed process tier's startup cohorts: which ones a run collects, and the one report
 * that joins cohorts collected on separate runners. It times nothing itself; the timers are in
 * native-tools-acceptance.ts. `bun deploy/native-samples.ts merge <parts> <out>` copies each
 * part's evidence into `<out>/<part>/` and writes the joined report to `<out>`. */
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export const NATIVE_SAMPLE_KINDS = [
  'browser',
  'python',
  'javascript',
  'desktop',
  'ssh',
] as const
export type NativeSampleKind = (typeof NATIVE_SAMPLE_KINDS)[number]
/** Fresh sandboxes timed per cohort on nightly measurements; normal runs may override via HERMITBOX_NATIVE_SAMPLE_COUNT. */
export const NATIVE_SAMPLE_COUNT = 30
export const NATIVE_MEASUREMENTS = 'native-process-measurements.json'
/** The artifact each acceptance part retains; the merged evidence keeps the bare name. */
export const NATIVE_EVIDENCE = 'installed-native-tools'

/** Sample count per cohort, defaulting to NATIVE_SAMPLE_COUNT (30) when unset. */
export function sampleCount(
  raw: string | undefined = process.env.HERMITBOX_NATIVE_SAMPLE_COUNT,
): number {
  if (raw === undefined || raw === '') return NATIVE_SAMPLE_COUNT
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`Invalid HERMITBOX_NATIVE_SAMPLE_COUNT: ${raw}`)
  return value
}

export type NativeMeasurements = {
  samples: Partial<Record<NativeSampleKind, number[]>>
} & Record<string, unknown>

/** Cohorts named by a comma list, in the order they are always collected. Unset means all. */
export function selectedSamples(value: string | undefined): NativeSampleKind[] {
  if (value === undefined) return [...NATIVE_SAMPLE_KINDS]
  if (value === 'none') return []
  const named = value.split(',')
  for (const kind of named)
    if (!(NATIVE_SAMPLE_KINDS as readonly string[]).includes(kind))
      throw new Error(`Unknown native sample cohort: ${kind}`)
  if (new Set(named).size !== named.length)
    throw new Error(`A native sample cohort is named twice: ${value}`)
  return NATIVE_SAMPLE_KINDS.filter((kind) => named.includes(kind))
}

/** One report from several runners' reports. Their host facts must agree, since the joined report
 * states them once, and no cohort may come from two runners. */
export function mergeMeasurements(
  reports: NativeMeasurements[],
): NativeMeasurements {
  if (reports.length === 0)
    throw new Error('No native process measurements to merge')
  const facts = (report: NativeMeasurements) => {
    const { samples: _, ...rest } = report
    return rest
  }
  const first = facts(reports[0])
  const samples: Partial<Record<NativeSampleKind, number[]>> = {}
  for (const report of reports) {
    for (const [key, value] of Object.entries(facts(report)))
      if (JSON.stringify(value) !== JSON.stringify(first[key]))
        throw new Error(`Native process measurements disagree on ${key}`)
    for (const key of Object.keys(first))
      if (!(key in report))
        throw new Error(`Native process measurements disagree on ${key}`)
    for (const [kind, values] of Object.entries(report.samples)) {
      if (!(NATIVE_SAMPLE_KINDS as readonly string[]).includes(kind))
        throw new Error(`Unknown native sample cohort: ${kind}`)
      if (kind in samples)
        throw new Error(`Native sample cohort ${kind} was collected twice`)
      samples[kind as NativeSampleKind] = values
    }
  }
  const ordered = Object.fromEntries(
    NATIVE_SAMPLE_KINDS.filter((kind) => kind in samples).map((kind) => [
      kind,
      samples[kind],
    ]),
  )
  return { ...first, samples: ordered }
}

/** The cohorts a complete run collects that this report lacks or holds short. */
export function missingSamples(
  report: NativeMeasurements,
  expected = sampleCount(),
): NativeSampleKind[] {
  return NATIVE_SAMPLE_KINDS.filter(
    (kind) => report.samples[kind]?.length !== expected,
  )
}

/** Copy every downloaded part's regular files (`<parts>/installed-native-tools-<part>/`, links
 * skipped) into `<out>/<part>/` and write the joined report. Returns the cohorts still missing. */
export function mergeEvidence(
  parts: string,
  out: string,
  expected = sampleCount(),
): NativeSampleKind[] {
  const prefix = `${NATIVE_EVIDENCE}-`
  const reports: NativeMeasurements[] = []
  mkdirSync(out, { recursive: true })
  for (const name of readdirSync(parts).sort()) {
    if (!name.startsWith(prefix) || !lstatSync(join(parts, name)).isDirectory())
      continue
    const target = join(out, name.slice(prefix.length))
    mkdirSync(target, { recursive: true })
    for (const file of readdirSync(join(parts, name))) {
      const source = join(parts, name, file)
      if (!lstatSync(source).isFile()) continue
      copyFileSync(source, join(target, file))
      if (file === NATIVE_MEASUREMENTS)
        reports.push(JSON.parse(readFileSync(source, 'utf8')))
    }
  }
  const merged = mergeMeasurements(reports)
  writeFileSync(
    join(out, NATIVE_MEASUREMENTS),
    `${JSON.stringify(merged, null, 2)}\n`,
  )
  return missingSamples(merged, expected)
}

if (import.meta.main) {
  const [command, parts, out] = Bun.argv.slice(2)
  if (command !== 'merge' || !parts || !out)
    throw new Error('Usage: native-samples.ts merge <parts> <out>')
  const expected = sampleCount()
  const missing = mergeEvidence(parts, out, expected)
  if (missing.length > 0) {
    console.error(
      `Native process measurements lack ${expected} samples of: ${missing.join(', ')}`,
    )
    process.exit(1)
  }
  console.log(`native_samples=${NATIVE_SAMPLE_KINDS.join(',')} n=${expected}`)
}
