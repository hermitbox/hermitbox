// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod'
import type { WorkloadSpec } from './wire.ts'

type AddressNetwork = Pick<WorkloadSpec, 'network' | 'egressAddresses'>

export const addressNetworkCheck = z.refine<AddressNetwork>(
  (spec) => spec.network !== 'none' || spec.egressAddresses == null,
  {
    path: ['egressAddresses'],
    error: 'Egress address rules require internet networking',
  },
)

// Stored specs need the same cross-field check without applying public create defaults.
export const savedAddressNetwork = z
  .custom<AddressNetwork>()
  .check(addressNetworkCheck)
