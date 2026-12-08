// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Release and nightly pre-release SemVer validation, precedence comparison, and Python PEP 440
 * version mapping. Used by release tooling, signed manifests, and CLI upgrade checks.
 * Not for GitHub API fetches or bundle downloads (`cli/src/bundle-download.ts`).
 */

const CORE = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)'
const PRERELEASE_ID = '(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)'
const MAX_VERSION_LENGTH = 64

export type ReleaseChannel = 'stable' | 'nightly'

/** SemVer 2.0.0 `MAJOR.MINOR.PATCH` with optional `-prerelease`, without `+build` metadata. */
export const RELEASE_VERSION_PATTERN = new RegExp(
  `^(${CORE})(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?$`,
)

/** Nightly pre-release version: `X.Y.Z-nightly.YYYYMMDD.N` (sorts strictly below `X.Y.Z`). */
export const NIGHTLY_VERSION_PATTERN = new RegExp(
  `^(${CORE})-nightly\\.(\\d{8})\\.([1-9]\\d*)$`,
)

export function isReleaseVersion(version: string): boolean {
  return (
    version.length <= MAX_VERSION_LENGTH &&
    RELEASE_VERSION_PATTERN.test(version)
  )
}

export function isNightlyVersion(version: string): boolean {
  return (
    version.length <= MAX_VERSION_LENGTH &&
    NIGHTLY_VERSION_PATTERN.test(version)
  )
}

type ParsedVersion = {
  core: [bigint, bigint, bigint]
  pre: string[]
}

function parseReleaseVersion(version: string): ParsedVersion {
  if (version.length > MAX_VERSION_LENGTH)
    throw new Error(`Invalid release version: ${version}`)
  const match = RELEASE_VERSION_PATTERN.exec(version)
  if (!match) throw new Error(`Invalid release version: ${version}`)
  const [major, minor, patch] = (match[1] as string).split('.').map(BigInt)
  const pre = match[2] ? match[2].split('.') : []
  return {
    core: [major ?? 0n, minor ?? 0n, patch ?? 0n],
    pre,
  }
}

/** SemVer 2.0.0 precedence: returns -1 when `a < b`, 0 when equal, 1 when `a > b`. */
export function compareReleaseVersion(a: string, b: string): number {
  const left = parseReleaseVersion(a)
  const right = parseReleaseVersion(b)
  for (let i = 0; i < 3; i++) {
    const lv = left.core[i] as bigint
    const rv = right.core[i] as bigint
    if (lv !== rv) return lv < rv ? -1 : 1
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const len = Math.min(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i++) {
    const li = left.pre[i] as string
    const ri = right.pre[i] as string
    if (li === ri) continue
    const lNum = /^\d+$/.test(li)
    const rNum = /^\d+$/.test(ri)
    if (lNum && rNum) return BigInt(li) < BigInt(ri) ? -1 : 1
    if (lNum !== rNum) return lNum ? -1 : 1
    return li < ri ? -1 : 1
  }
  if (left.pre.length === right.pre.length) return 0
  return left.pre.length < right.pre.length ? -1 : 1
}

/** Whether `candidate` sorts strictly after `current` under SemVer 2.0.0 precedence. */
export function newerRelease(candidate: string, current: string): boolean {
  return compareReleaseVersion(candidate, current) > 0
}

/** PEP 440 package version corresponding to `version` (maps nightlies to `.devYYYYMMDDNNNNNN`). */
export function expectedPythonVersion(version: string): string {
  const match = NIGHTLY_VERSION_PATTERN.exec(version)
  if (!match) return version
  const [, base, date, run] = match
  return `${base}.dev${date}${(run as string).padStart(6, '0')}`
}
