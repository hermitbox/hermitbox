// SPDX-License-Identifier: AGPL-3.0-only
/** Read the same direct, current measurements used by the bundled alert rules. */
import { SDK_DEFAULTS } from '../../control/src/sdk-defaults.ts'

type Signals = {
  reconciliationIssues?: number
  edgeVersionLag?: number
  fleetLedgerAvailable?: number
  failedUploads?: number
}
const samples: [keyof Signals, RegExp][] = [
  ['reconciliationIssues', /^hermitboxd_issues\s+(\S+)$/],
  ['edgeVersionLag', /^hermitbox_edge_version_lag\s+(\S+)$/],
  [
    'fleetLedgerAvailable',
    /^hermitbox_control_fleet_metrics_available\s+(\S+)$/,
  ],
  [
    'failedUploads',
    /^hermitbox_control_archive_upload_queue\{state="failed"\}\s+(\S+)$/,
  ],
]

function collect(line: string, signals: Signals) {
  for (const [name, pattern] of samples) {
    const match = pattern.exec(line)
    if (!match) continue
    const value = Number(match[1])
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      (name === 'fleetLedgerAvailable' && value > 1)
    )
      throw new Error(
        'The metrics endpoint returned an invalid Hermitbox gauge',
      )
    if (signals[name] !== undefined)
      throw new Error('The metrics endpoint repeated a Hermitbox gauge')
    signals[name] = value
  }
}

async function read(url: URL, token: string | undefined) {
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error(
      'Use an HTTP or HTTPS metrics URL without embedded credentials',
    )
  const response = await fetch(url, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`The metrics endpoint returned HTTP ${response.status}`)
  }
  const signals: Signals = {}
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) collect(line.trimEnd(), signals)
    if (pending.length > SDK_DEFAULTS.captureBytes)
      throw new Error('The metrics endpoint returned an oversized line')
  }
  collect((pending + decoder.decode()).trimEnd(), signals)
  return signals
}

export async function doctorMetrics(args: string[]) {
  const options = args.filter((arg) => arg !== '--json')
  const fleet = options.length === 1 && options[0] === '--fleet'
  if (!fleet && (options.length !== 2 || options[0] !== '--metrics'))
    throw new Error(
      'Usage: hermitbox doctor [--fleet | --metrics <url>] [--json]',
    )
  const token = fleet ? process.env.HERMITBOX_OPERATOR_TOKEN : undefined
  if (fleet && !token)
    throw new Error(
      'Set HERMITBOX_OPERATOR_TOKEN to read the private control listener',
    )
  const url = fleet
    ? new URL(
        '/metrics',
        process.env.HERMITBOX_OPERATOR_API ?? 'http://127.0.0.1:8081',
      )
    : new URL(options[1]!)
  const signals = await read(url, token)
  const findings: string[] = []
  if (
    !Object.keys(signals).length ||
    (fleet && signals.fleetLedgerAvailable === undefined)
  )
    throw new Error(
      'The endpoint did not return the expected Hermitbox measurements',
    )
  if (signals.fleetLedgerAvailable === 0)
    findings.push('Control could not read the archive and lease ledger.')
  if (signals.fleetLedgerAvailable === 1 && signals.failedUploads === undefined)
    findings.push('Control did not report the failed archive upload count.')
  if (signals.failedUploads)
    findings.push(
      signals.failedUploads === 1
        ? 'One archive upload needs retry.'
        : `${signals.failedUploads} archive uploads need retry.`,
    )
  if (signals.reconciliationIssues)
    findings.push(
      `${signals.reconciliationIssues} open reconciliation issues on the host. Inspect hermitboxd doctor for the affected workloads.`,
    )
  if (signals.edgeVersionLag)
    findings.push(
      'The edge route feed is behind. Check its connection to control.',
    )
  const healthy = findings.length === 0
  if (args.includes('--json'))
    console.log(JSON.stringify({ healthy, signals, findings }))
  else
    console.log(
      healthy
        ? 'The reported Hermitbox measurements are healthy.'
        : findings.join('\n'),
    )
  if (!healthy) process.exitCode = 1
}
