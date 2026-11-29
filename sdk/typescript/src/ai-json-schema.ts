// SPDX-License-Identifier: Apache-2.0
/** Export the catalog's closed object schemas for providers that accept JSON Schema. */
import type { ZodTypeAny } from 'zod/v3'
import { zodToJsonSchema } from 'zod-to-json-schema'

export function toolParameters(input: ZodTypeAny) {
  const schema = zodToJsonSchema(input, {
    target: 'jsonSchema7',
    $refStrategy: 'none',
  })
  if (!('properties' in schema))
    throw new TypeError('Tool parameters must be an object')
  return {
    ...schema,
    type: 'object' as const,
    additionalProperties: false as const,
    required: schema.required ?? [],
  }
}
