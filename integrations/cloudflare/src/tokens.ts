// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Cryptographic capability helpers for `@hermitbox/cloudflare`: HMAC-SHA256
 * sandbox capability tokens, constant-time bearer comparison using Web Crypto,
 * and portable base64 conversion safe for both Cloudflare Workers and Bun.
 *
 * This module owns no routing, storage, or Container runtime state.
 */

export type SandboxTokenClaims = {
  sub: string
  epoch: number
  exp: number
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4)
  try {
    const binary = atob(padded.replaceAll('-', '+').replaceAll('_', '/'))
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
  } catch {
    return null
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

export async function timingSafeEqualText(
  a: string,
  b: string,
): Promise<boolean> {
  const enc = new TextEncoder()
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ])
  const va = new Uint8Array(da)
  const vb = new Uint8Array(db)
  let diff = a.length ^ b.length
  for (let i = 0; i < va.length; i++) diff |= (va[i] ?? 0) ^ (vb[i] ?? 0)
  return diff === 0
}

export async function signSandboxToken(
  secret: string,
  claims: SandboxTokenClaims,
): Promise<string> {
  const payload = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify(claims)),
  )
  const key = await importHmacKey(secret)
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(payload),
  )
  return `hbx.${payload}.${bytesToBase64Url(new Uint8Array(sig))}`
}

export async function verifySandboxToken(
  secret: string,
  token: string,
  expectedSandboxId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SandboxTokenClaims | null> {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'hbx') return null
  const payload = parts[1] ?? ''
  const sigBytes = base64UrlToBytes(parts[2] ?? '')
  const payloadBytes = base64UrlToBytes(payload)
  if (!sigBytes || !payloadBytes) return null

  const key = await importHmacKey(secret)
  const sigBuffer = sigBytes.buffer.slice(
    sigBytes.byteOffset,
    sigBytes.byteOffset + sigBytes.byteLength,
  ) as ArrayBuffer
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBuffer,
    new TextEncoder().encode(payload),
  )
  if (!valid) return null

  try {
    const claims = JSON.parse(
      new TextDecoder().decode(payloadBytes),
    ) as SandboxTokenClaims
    if (
      claims.sub !== expectedSandboxId ||
      typeof claims.exp !== 'number' ||
      claims.exp <= nowSeconds
    )
      return null
    return claims
  } catch {
    return null
  }
}
