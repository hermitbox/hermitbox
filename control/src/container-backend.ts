// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Re-exports the canonical ContainerBackend contract and capability refusal checks
 * from the Apache-2.0 TypeScript SDK so control plane code never duplicates or drifts
 * from the backend interface.
 */

export * from '../../sdk/typescript/src/backend.ts'
