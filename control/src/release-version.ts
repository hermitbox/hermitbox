// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Release and nightly pre-release SemVer validation, precedence comparison, and Python PEP 440
 * version mapping. Used by release tooling, signed manifests, and CLI upgrade checks.
 * Not for GitHub API fetches or bundle downloads (`cli/src/bundle-download.ts`).
 */

import { compare, parse, type SemVer } from 'semver'

const MAX_VERSION_LENGTH = 64

export type ReleaseChannel = 'stable' | 'nightly'

function parseStrict(version: string): SemVer | null {
  if (version.length > MAX_VERSION_LENGTH) return null
  const parsed = parse(version)
  if (!parsed || parsed.build.length > 0 || parsed.version !== version) {
    return null
  }
  return parsed
}

function parseNightly(
  version: string,
): { base: string; date: string; run: number } | null {
  const parsed = parseStrict(version)
  if (!parsed || parsed.prerelease.length !== 3) return null
  if (parsed.prerelease[0] !== 'nightly') return null
  const date = parsed.prerelease[1]
  const run = parsed.prerelease[2]
  if (typeof date !== 'number' || date < 10000000 || date > 99999999) {
    return null
  }
  if (typeof run !== 'number' || run < 1) return null
  return {
    base: `${parsed.major}.${parsed.minor}.${parsed.patch}`,
    date: String(date),
    run,
  }
}

export function isReleaseVersion(version: string): boolean {
  return parseStrict(version) !== null
}

export function isNightlyVersion(version: string): boolean {
  return parseNightly(version) !== null
}

/** SemVer 2.0.0 precedence: returns -1 when `a < b`, 0 when equal, 1 when `a > b`. */
export function compareReleaseVersion(a: string, b: string): number {
  const left = parseStrict(a)
  if (!left) throw new Error(`Invalid release version: ${a}`)
  const right = parseStrict(b)
  if (!right) throw new Error(`Invalid release version: ${b}`)
  return compare(left, right)
}

/** Whether `candidate` sorts strictly after `current` under SemVer 2.0.0 precedence. */
export function newerRelease(candidate: string, current: string): boolean {
  return compareReleaseVersion(candidate, current) > 0
}

/** PEP 440 package version corresponding to `version` (maps nightlies to `.devYYYYMMDDNNNNNN`). */
export function expectedPythonVersion(version: string): string {
  const nightly = parseNightly(version)
  if (!nightly) return version
  return `${nightly.base}.dev${nightly.date}${String(nightly.run).padStart(6, '0')}`
}
