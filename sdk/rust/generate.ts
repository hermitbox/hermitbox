// SPDX-License-Identifier: Apache-2.0
/** Generate Rust SDK wire types and contract defaults from the committed OpenAPI documents
 * and the shared wasm Git bridge source. Private HTTP and handle logic live outside generated code. */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

type JsonSchema = {
  type?: string | string[]
  const?: string
  enum?: string[]
  format?: string
  minimum?: number
  exclusiveMinimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  default?: unknown
  description?: string
  $ref?: string
  items?: JsonSchema | boolean
  properties?: Record<string, JsonSchema | boolean>
  required?: string[]
  additionalProperties?: JsonSchema | boolean
  propertyNames?: JsonSchema
  oneOf?: JsonSchema[]
  anyOf?: JsonSchema[]
  not?: JsonSchema
}

const mode = process.argv[2]
if (mode !== 'generate' && mode !== 'check') {
  throw new Error('usage: sdk/rust/generate.ts generate | check')
}

const publicSpec = JSON.parse(
  readFileSync(
    new URL('../../control/openapi/hermitbox.openapi.json', import.meta.url),
    'utf8',
  ),
) as {
  'x-hermitbox-sdk': Record<string, unknown>
  components: { schemas: Record<string, JsonSchema> }
}

const agentSpec = JSON.parse(
  readFileSync(new URL('../../agent/openapi.json', import.meta.url), 'utf8'),
) as {
  'x-hermitbox-kernels': Record<string, unknown>
  'x-hermitbox-tools': Record<string, unknown>
  components: { schemas: Record<string, JsonSchema> }
}

const gitProxySource = readFileSync(
  new URL('../git-proxy.js', import.meta.url),
  'utf8',
)
  .split('\n')
  .slice(1)
  .join('\n')

const licenceTag = 'SPDX-' + 'License-Identifier'

const RUST_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'const',
  'continue',
  'crate',
  'dyn',
  'else',
  'enum',
  'extern',
  'false',
  'fn',
  'for',
  'if',
  'impl',
  'in',
  'let',
  'loop',
  'match',
  'mod',
  'move',
  'mut',
  'pub',
  'ref',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'super',
  'trait',
  'true',
  'type',
  'unsafe',
  'use',
  'where',
  'while',
  'try',
])

function toPascal(input: string): string {
  return input
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('')
}

function toSnake(input: string): string {
  const raw = input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase()
  return RUST_KEYWORDS.has(raw) ? `r#${raw}` : raw
}

function rustString(value: string): string {
  return JSON.stringify(value)
}

function rustRawString(value: string): string {
  let hashes = '#'
  while (value.includes(`"${hashes}`)) hashes += '#'
  return `r${hashes}"${value}"${hashes}`
}

function unwrapNullable(schema: JsonSchema): {
  inner: JsonSchema
  nullable: boolean
} {
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t) => t !== 'null')
    if (nonNull.length === 1 && schema.type.includes('null')) {
      return { inner: { ...schema, type: nonNull[0] }, nullable: true }
    }
  }
  if (schema.anyOf && schema.anyOf.length === 2) {
    const nonNull = schema.anyOf.filter((s) => s.type !== 'null')
    if (nonNull.length === 1) {
      return { inner: nonNull[0]!, nullable: true }
    }
  }
  return { inner: schema, nullable: false }
}

function isStringOrInt(schema: JsonSchema): {
  matched: boolean
  nullable: boolean
} {
  if (!schema.anyOf) return { matched: false, nullable: false }
  const types = new Set(schema.anyOf.map((s) => s.type))
  const hasNull = types.delete('null')
  return {
    matched: types.size === 2 && types.has('string') && types.has('integer'),
    nullable: hasNull,
  }
}

function isCommandSchema(schema: JsonSchema): boolean {
  if (!schema.anyOf || schema.anyOf.length !== 2) return false
  const hasString = schema.anyOf.some((s) => s.type === 'string')
  const hasStringArray = schema.anyOf.some(
    (s) =>
      s.type === 'array' &&
      typeof s.items === 'object' &&
      s.items.type === 'string',
  )
  return hasString && hasStringArray
}

function isNonNegativeInt(schema: JsonSchema): boolean {
  if (schema.type !== 'integer') return false
  if (
    schema.format === 'uint' ||
    schema.format === 'uint32' ||
    schema.format === 'uint16'
  ) {
    return true
  }
  if (typeof schema.minimum === 'number' && schema.minimum >= 0) return true
  if (
    typeof schema.exclusiveMinimum === 'number' &&
    schema.exclusiveMinimum >= 0
  ) {
    return true
  }
  return false
}

function intRustType(schema: JsonSchema): string {
  if (
    schema.format === 'uint16' ||
    (isNonNegativeInt(schema) && schema.maximum === 65535)
  ) {
    return 'u16'
  }
  if (schema.format === 'uint32') return 'u32'
  if (isNonNegativeInt(schema)) return 'u64'
  return 'i64'
}

const SHARED_ENUMS: Array<{ name: string; values: string[] }> = [
  {
    name: 'Isolation',
    values: ['container', 'process', 'wasm', 'vm', 'gvisor'],
  },
  {
    name: 'Guarantee',
    values: [
      'separate-users',
      'memory-limit',
      'cpu-limit',
      'private-network',
      'host-firewall',
      'own-kernel',
      'memory-sleep',
      'browser-sandbox',
      'private-pids',
    ],
  },
  {
    name: 'SandboxState',
    values: [
      'creating',
      'stopped',
      'starting',
      'running',
      'sleeping',
      'resting',
      'restoring',
      'failed',
    ],
  },
  {
    name: 'SandboxEngine',
    values: ['docker', 'podman', 'firecracker', 'process', 'agentos', 'cloudflare'],
  },
  { name: 'NetworkMode', values: ['internet', 'none'] },
  {
    name: 'WebhookKind',
    values: [
      'created',
      'running',
      'sleeping',
      'woken',
      'resting',
      'deleted',
      'failed',
      'ttl_expired',
      'idle_slept',
    ],
  },
  { name: 'ServiceKind', values: ['postgres', 'redis'] },
  { name: 'RequiredTool', values: ['desktop', 'ssh'] },
  { name: 'SshTransport', values: ['tcp', 'websocket'] },
  { name: 'WakeSource', values: ['request', 'edge'] },
  { name: 'WakeTier', values: ['resumed', 'booted', 'restored'] },
  { name: 'ProjectState', values: ['active', 'frozen', 'deleted'] },
  { name: 'RestartPolicy', values: ['no', 'on-failure'] },
  { name: 'PortProtocol', values: ['tcp', 'udp'] },
  { name: 'PortAudience', values: ['public', 'private'] },
  { name: 'PortFront', values: ['http', 'tls', 'port'] },
  { name: 'LogStreamKind', values: ['stdout', 'stderr', 'end', 'gap'] },
  { name: 'NetworkCoverage', values: ['unavailable', 'hostname-gateway'] },
  { name: 'NetworkService', values: ['dns', 'http', 'tls'] },
  { name: 'NetworkOutcome', values: ['reached', 'denied'] },
  { name: 'KernelLanguage', values: ['python', 'javascript'] },
]

function sharedEnumName(values: string[]): string | undefined {
  const key = values.join('\0')
  return SHARED_ENUMS.find((entry) => entry.values.join('\0') === key)?.name
}

const REDACTED_FIELDS: Record<string, Set<string>> = {
  MakeRequest: new Set(['secrets']),
  MakeRequestMountCredentials: new Set([
    'access_key_id',
    'secret_access_key',
    'session_token',
  ]),
  SandboxToken: new Set(['token']),
  SshCreated: new Set(['key']),
  ToolAccess: new Set(['url']),
  WebhookCreated: new Set(['secret']),
}

function schemaFingerprint(schema: JsonSchema): string {
  return JSON.stringify(schema)
}

class RustEmitter {
  private readonly items = new Map<string, string>()
  private readonly noEq = new Set<string>()
  private readonly namedObjects = new Map<string, string>()
  private needsValue = false
  private needsBTreeMap = false
  private needsEventId = false
  private needsCommand = false

  registerNamedObject(schema: JsonSchema, name: string): void {
    this.namedObjects.set(schemaFingerprint(schema), name)
  }

  emitEnum(name: string, values: string[]): string {
    if (this.items.has(name)) return name
    const lines = [
      '#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]',
      `pub enum ${name} {`,
    ]
    for (const value of values) {
      lines.push(`    #[serde(rename = ${rustString(value)})]`)
      lines.push(`    ${toPascal(value)},`)
    }
    lines.push('}')
    lines.push('')
    lines.push(`impl ${name} {`)
    lines.push('    /// Wire string representation as sent in the public API.')
    lines.push("    pub const fn as_str(&self) -> &'static str {")
    lines.push('        match self {')
    for (const value of values) {
      lines.push(`            Self::${toPascal(value)} => ${rustString(value)},`)
    }
    lines.push('        }')
    lines.push('    }')
    lines.push('}')
    lines.push('')
    lines.push(`impl std::fmt::Display for ${name} {`)
    lines.push(
      "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
    )
    lines.push('        f.write_str(self.as_str())')
    lines.push('    }')
    lines.push('}')
    this.items.set(name, lines.join('\n'))
    return name
  }

  private isEqType(ty: string): boolean {
    if (ty.includes('f64')) return false
    for (const name of this.noEq) {
      if (new RegExp(`\\b${name}\\b`).test(ty)) return false
    }
    return true
  }

  resolveType(schema: JsonSchema | boolean, hint: string): string {
    if (typeof schema === 'boolean' || Object.keys(schema).length === 0) {
      this.needsValue = true
      return 'Value'
    }
    if (schema.$ref) {
      const name = schema.$ref.split('/').at(-1)!
      return name === 'Language' ? 'KernelLanguage' : name
    }
    if (isCommandSchema(schema)) {
      this.needsCommand = true
      return 'Command'
    }
    const strInt = isStringOrInt(schema)
    if (strInt.matched) {
      this.needsEventId = true
      return strInt.nullable ? 'Option<EventId>' : 'EventId'
    }
    const { inner, nullable } = unwrapNullable(schema)
    const base = this.resolveNonNull(inner, hint)
    return nullable ? `Option<${base}>` : base
  }

  private resolveNonNull(schema: JsonSchema, hint: string): string {
    if (schema.$ref) {
      const name = schema.$ref.split('/').at(-1)!
      return name === 'Language' ? 'KernelLanguage' : name
    }
    if (schema.enum && schema.type === 'string') {
      const name = sharedEnumName(schema.enum) ?? hint
      return this.emitEnum(name, schema.enum)
    }
    if (schema.type === 'string') return 'String'
    if (schema.type === 'boolean') return 'bool'
    if (schema.type === 'integer') return intRustType(schema)
    if (schema.type === 'number') return 'f64'
    if (schema.type === 'array') {
      const itemSchema = schema.items ?? true
      if (
        schema.minItems === 2 &&
        schema.maxItems === 2 &&
        typeof itemSchema === 'object' &&
        itemSchema.type === 'integer'
      ) {
        return `[${intRustType(itemSchema)}; 2]`
      }
      const itemHint = hint.endsWith('s') ? hint.slice(0, -1) : `${hint}Item`
      const itemType = this.resolveType(itemSchema, itemHint)
      return `Vec<${itemType}>`
    }
    if (schema.type === 'object') {
      if (!schema.properties || Object.keys(schema.properties).length === 0) {
        if (schema.propertyNames?.enum) {
          this.needsBTreeMap = true
          const keyType = this.emitEnum(
            sharedEnumName(schema.propertyNames.enum) ?? `${hint}Key`,
            schema.propertyNames.enum,
          )
          const valueType = this.resolveType(
            schema.additionalProperties ?? true,
            `${hint}Value`,
          )
          return `BTreeMap<${keyType}, ${valueType}>`
        }
        if (
          schema.additionalProperties !== undefined &&
          schema.additionalProperties !== false
        ) {
          this.needsBTreeMap = true
          const valueType = this.resolveType(
            schema.additionalProperties,
            `${hint}Value`,
          )
          return `BTreeMap<String, ${valueType}>`
        }
        this.needsValue = true
        return 'Value'
      }
      const existing = this.namedObjects.get(schemaFingerprint(schema))
      if (existing) return existing
      const deriveDefault =
        hint.startsWith('MakeRequest') && hint !== 'MakeRequestRestart'
      this.emitStruct(hint, schema, deriveDefault, deriveDefault)
      return hint
    }
    this.needsValue = true
    return 'Value'
  }

  emitStruct(
    name: string,
    schema: JsonSchema,
    deriveDefault: boolean,
    extraSkipNull = false,
  ): void {
    if (this.items.has(name)) return
    this.namedObjects.set(schemaFingerprint(schema), name)
    const required = new Set(schema.required ?? [])
    const properties = schema.properties ?? {}
    const fields: Array<{
      wire: string
      rust: string
      ty: string
      optional: boolean
      req: boolean
    }> = []
    let eq = true
    for (const [wire, prop] of Object.entries(properties)) {
      const hint = `${name}${toPascal(wire)}`
      let ty = this.resolveType(prop, hint)
      const isRequired = required.has(wire)
      const alreadyOpt = ty.startsWith('Option<')
      const optional = !isRequired || alreadyOpt
      if (!isRequired && !alreadyOpt) ty = `Option<${ty}>`
      if (!this.isEqType(ty)) eq = false
      fields.push({ wire, rust: toSnake(wire), ty, optional, req: isRequired })
    }
    if (!eq) this.noEq.add(name)
    const redacted = REDACTED_FIELDS[name]
    const derives = [
      ...(redacted ? [] : ['Debug']),
      'Clone',
      'PartialEq',
      ...(eq ? ['Eq'] : []),
      ...(deriveDefault ? ['Default'] : []),
      'Serialize',
      'Deserialize',
    ]
    const lines = [`#[derive(${derives.join(', ')})]`]
    lines.push(`pub struct ${name} {`)
    for (const field of fields) {
      if (field.rust.replace(/^r#/, '') !== field.wire) {
        lines.push(`    #[serde(rename = ${rustString(field.wire)})]`)
      }
      if (field.optional) {
        lines.push(
          extraSkipNull || !field.req
            ? '    #[serde(default, skip_serializing_if = "Option::is_none")]'
            : '    #[serde(default)]',
        )
      }
      lines.push(`    pub ${field.rust}: ${field.ty},`)
    }
    lines.push('}')
    if (redacted) {
      lines.push('')
      lines.push(`impl std::fmt::Debug for ${name} {`)
      lines.push(
        "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
      )
      lines.push(`        f.debug_struct(${rustString(name)})`)
      for (const field of fields) {
        const label = field.rust.replace(/^r#/, '')
        if (redacted.has(label)) {
          if (field.ty.startsWith('Option<BTreeMap<')) {
            lines.push(
              `            .field(\n                ${rustString(label)},\n                &self.${field.rust}.as_ref().map(|m| m.keys().collect::<Vec<_>>()),\n            )`,
            )
          } else if (field.ty.startsWith('Option<')) {
            lines.push(
              `            .field(\n                ${rustString(label)},\n                &self.${field.rust}.as_ref().map(|_| "[redacted]"),\n            )`,
            )
          } else {
            lines.push(`            .field(${rustString(label)}, &"[redacted]")`)
          }
        } else {
          lines.push(`            .field(${rustString(label)}, &self.${field.rust})`)
        }
      }
      lines.push('            .finish()')
      lines.push('    }')
      lines.push('}')
    }
    this.items.set(name, lines.join('\n'))
  }

  emitTaggedUnion(name: string, variants: JsonSchema[]): void {
    if (this.items.has(name)) return
    let eq = true
    const variantBlocks: string[] = []
    for (const branch of variants) {
      const tag = branch.properties?.type
      if (typeof tag !== 'object' || !tag.const) {
        throw new Error(`Tagged union ${name} missing const type`)
      }
      const wireTag = tag.const
      const variantName = toPascal(wireTag)
      const required = new Set(branch.required ?? [])
      const entries = Object.entries(branch.properties ?? {}).filter(
        ([key]) => key !== 'type',
      )
      if (entries.length === 0) {
        variantBlocks.push(
          `    #[serde(rename = ${rustString(wireTag)})]\n    ${variantName},`,
        )
        continue
      }
      const fieldMeta: Array<{
        wire: string
        rust: string
        ty: string
        attrs: string[]
      }> = []
      for (const [wire, prop] of entries) {
        const hint = `${name}${variantName}${toPascal(wire)}`
        let ty = this.resolveType(prop, hint)
        const isRequired = required.has(wire)
        if (!isRequired && !ty.startsWith('Option<')) ty = `Option<${ty}>`
        if (!this.isEqType(ty)) eq = false
        const rust = toSnake(wire)
        const attrs: string[] = []
        if (rust.replace(/^r#/, '') !== wire) {
          attrs.push(`#[serde(rename = ${rustString(wire)})]`)
        }
        if (!isRequired || ty.startsWith('Option<')) {
          attrs.push(
            !isRequired
              ? '#[serde(default, skip_serializing_if = "Option::is_none")]'
              : '#[serde(default)]',
          )
        }
        fieldMeta.push({ wire, rust, ty, attrs })
      }
      const hasAttrs = fieldMeta.some((f) => f.attrs.length > 0)
      const inlineFields = fieldMeta.map((f) => `${f.rust}: ${f.ty}`).join(', ')
      const inlineLine = `    ${variantName} { ${inlineFields} },`
      if (!hasAttrs && fieldMeta.length <= 2 && inlineLine.length <= 100) {
        variantBlocks.push(
          `    #[serde(rename = ${rustString(wireTag)})]\n${inlineLine}`,
        )
      } else {
        const fieldLines = fieldMeta.flatMap((f) => [
          ...f.attrs.map((a) => `        ${a}`),
          `        ${f.rust}: ${f.ty},`,
        ])
        variantBlocks.push(
          `    #[serde(rename = ${rustString(wireTag)})]\n    ${variantName} {\n${fieldLines.join('\n')}\n    },`,
        )
      }
    }
    if (!eq) this.noEq.add(name)
    const derives = [
      'Debug',
      'Clone',
      'PartialEq',
      ...(eq ? ['Eq'] : []),
      'Serialize',
      'Deserialize',
    ]
    const block = [
      `#[derive(${derives.join(', ')})]`,
      '#[serde(tag = "type")]',
      `pub enum ${name} {`,
      ...variantBlocks,
      '}',
    ].join('\n')
    this.items.set(name, block)
  }

  emitSandboxEvent(schema: JsonSchema): void {
    const branches = schema.oneOf ?? []
    const other = branches.find((b) => !b.$ref)
    if (!other) throw new Error('SandboxEvent missing fallback branch')
    this.emitStruct('GenericSandboxEvent', other, false)
    const eq =
      !this.noEq.has('SandboxWokenEvent') &&
      !this.noEq.has('GenericSandboxEvent')
    if (!eq) this.noEq.add('SandboxEvent')
    const derives = [
      'Debug',
      'Clone',
      'PartialEq',
      ...(eq ? ['Eq'] : []),
      'Serialize',
      'Deserialize',
    ]
    this.items.set(
      'SandboxEvent',
      [
        `#[derive(${derives.join(', ')})]`,
        '#[serde(untagged)]',
        'pub enum SandboxEvent {',
        '    Woken(SandboxWokenEvent),',
        '    Other(GenericSandboxEvent),',
        '}',
      ].join('\n'),
    )
  }

  render(docComment: string, extraImports: string[] = []): string {
    const uses = [
      'use serde::{Deserialize, Serialize};',
      ...(this.needsValue ? ['use serde_json::Value;'] : []),
      ...(this.needsBTreeMap ? ['use std::collections::BTreeMap;'] : []),
      ...extraImports,
    ].sort()
    const header = [
      `// ${licenceTag}: Apache-2.0`,
      '// Generated by sdk/rust/generate.ts.',
      `//! ${docComment}`,
      '',
      ...uses,
      '',
    ]
    const extras: string[] = []
    if (this.needsEventId) {
      extras.push(
        [
          '/// Event identifier or epoch encoded as either a string or an integer.',
          '#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]',
          '#[serde(untagged)]',
          'pub enum EventId {',
          '    String(String),',
          '    Integer(i64),',
          '}',
          '',
          'impl std::fmt::Display for EventId {',
          "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
          '        match self {',
          '            Self::String(value) => f.write_str(value),',
          '            Self::Integer(value) => write!(f, "{value}"),',
          '        }',
          '    }',
          '}',
        ].join('\n'),
      )
    }
    if (this.needsCommand) {
      extras.push(
        [
          '/// Command passed to the agent: a shell string (`sh -c`) or a direct argument vector.',
          '#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]',
          '#[serde(untagged)]',
          'pub enum Command {',
          '    Shell(String),',
          '    Argv(Vec<String>),',
          '}',
          '',
          'impl From<&str> for Command {',
          '    fn from(value: &str) -> Self {',
          '        Self::Shell(value.to_owned())',
          '    }',
          '}',
          '',
          'impl From<String> for Command {',
          '    fn from(value: String) -> Self {',
          '        Self::Shell(value)',
          '    }',
          '}',
          '',
          'impl From<Vec<String>> for Command {',
          '    fn from(value: Vec<String>) -> Self {',
          '        Self::Argv(value)',
          '    }',
          '}',
          '',
          'impl From<&[&str]> for Command {',
          '    fn from(value: &[&str]) -> Self {',
          '        Self::Argv(value.iter().map(|part| (*part).to_owned()).collect())',
          '    }',
          '}',
          '',
          'impl<const N: usize> From<[&str; N]> for Command {',
          '    fn from(value: [&str; N]) -> Self {',
          '        Self::Argv(value.into_iter().map(str::to_owned).collect())',
          '    }',
          '}',
          '',
          'impl<const N: usize> From<[String; N]> for Command {',
          '    fn from(value: [String; N]) -> Self {',
          '        Self::Argv(value.into_iter().collect())',
          '    }',
          '}',
        ].join('\n'),
      )
    }
    return `${header.join('\n')}${[...extras, ...this.items.values()].join('\n\n')}\n`
  }
}

function generateApiCore(): string {
  const schemas = publicSpec.components.schemas
  const emitter = new RustEmitter()
  const requestStructs = new Set(['MakeRequest', 'LifetimeRequest'])
  const order = [
    'Error',
    'FileInfo',
    'SandboxBackend',
    'SandboxToken',
    'Snapshot',
    'SandboxMetrics',
    'SandboxMetricsSample',
    'SandboxMetricsHistory',
    'SandboxWokenData',
    'SandboxWokenEvent',
    'SandboxEvent',
    'SandboxExplanations',
    'Sandbox',
    'MakeRequest',
    'LifetimeRequest',
    'Project',
  ]
  for (const name of order) {
    const schema = schemas[name]
    if (!schema) throw new Error(`Missing public OpenAPI schema: ${name}`)
    if (name === 'SandboxEvent') {
      emitter.emitSandboxEvent(schema)
    } else {
      emitter.emitStruct(
        name,
        schema,
        requestStructs.has(name),
        name === 'MakeRequest',
      )
    }
  }
  return emitter.render(
    'Generated core public API wire models from `control/openapi/hermitbox.openapi.json`. Not for HTTP logic or handle state.',
  )
}

function generateApiOperations(): string {
  const schemas = publicSpec.components.schemas
  const emitter = new RustEmitter()
  const requestStructs = new Set([
    'ExecRequest',
    'WebhookRequest',
    'TemplateVersionRequest',
    'SshRegister',
  ])
  // Deduplicate identical nested schemas across AgentProcess/AgentEvent/AgentLogFrame/Error.
  const agentResult = schemas.AgentResult
  if (!agentResult) throw new Error('Missing AgentResult schema')
  emitter.emitStruct('AgentResult', agentResult, false)
  const logChunk = (schemas.AgentLogFrame?.oneOf?.[1]?.properties?.chunk ??
    undefined) as JsonSchema | undefined
  if (logChunk) {
    emitter.emitStruct('AgentLogChunk', logChunk, false)
  }
  const errorPayload = schemas.Error?.properties?.error as
    | JsonSchema
    | undefined
  if (errorPayload) {
    emitter.registerNamedObject(errorPayload, 'super::api::ErrorError')
  }
  const order = [
    'AgentProcess',
    'AgentStart',
    'AgentExposed',
    'AgentEvent',
    'AgentLogFrame',
    'ExecRequest',
    'ExecEvent',
    'SshAddress',
    'SshRegister',
    'Webhook',
    'WebhookCreated',
    'WebhookRequest',
    'TemplateVersionRequest',
  ]
  for (const name of order) {
    const schema = schemas[name]
    if (!schema) throw new Error(`Missing public OpenAPI schema: ${name}`)
    if (schema.oneOf) {
      emitter.emitTaggedUnion(name, schema.oneOf)
    } else if (schema.anyOf) {
      emitter.emitTaggedUnion(name, schema.anyOf)
    } else {
      emitter.emitStruct(name, schema, requestStructs.has(name))
    }
  }
  return emitter.render(
    'Generated process, SSH, webhook and template wire models from `control/openapi/hermitbox.openapi.json`. Not for HTTP logic or handle state.',
  )
}

function generateAgent(): string {
  const schemas = agentSpec.components.schemas
  const emitter = new RustEmitter()
  const language = schemas.Language
  if (!language?.enum) throw new Error('Missing agent Language enum')
  emitter.emitEnum('KernelLanguage', language.enum)
  const engine = schemas.BrowserEngine
  if (!engine?.enum) throw new Error('Missing agent BrowserEngine enum')
  emitter.emitEnum('BrowserEngine', engine.enum)
  for (const name of ['KernelView', 'ToolAccess', 'MountView', 'SshCreated']) {
    const schema = schemas[name]
    if (!schema) throw new Error(`Missing agent OpenAPI schema: ${name}`)
    emitter.emitStruct(name, schema, false)
  }
  const kernelEvent = schemas.KernelEvent
  if (!kernelEvent?.oneOf) throw new Error('Missing agent KernelEvent schema')
  emitter.emitTaggedUnion('KernelEvent', kernelEvent.oneOf)
  return emitter.render(
    'Generated agent wire models from `agent/openapi.json`. Not for transport or kernel state.',
  )
}

function generateDefaults(): string {
  const sdk = publicSpec['x-hermitbox-sdk'] as {
    stdinBytes: number
    guestFrameBytes: number
    archiveBytes: number
    archiveEntries: number
    agentVersion: number
    secondMs: number
    captureBytes: number
    logProcess: string
    tokenRenewBeforeSeconds: number
    gitTimeoutSeconds: number
    templateStepTimeoutSeconds: number
    runTimeoutSeconds: number
    sparePorts: number
    units: Record<string, number>
    fileChunkBytes: number
    entrypoint: string[]
  }
  const kernels = agentSpec['x-hermitbox-kernels'] as {
    defaultTimeoutSeconds: number
    version: number
  }
  const tools = agentSpec['x-hermitbox-tools'] as {
    version: number
  }
  const hourSecs = sdk.units.h!
  const minSecs = sdk.units.m!
  const durationExpr = (secs: number): string => {
    if (secs % hourSecs === 0)
      return `Duration::from_hours(${secs / hourSecs})`
    if (secs % minSecs === 0) return `Duration::from_mins(${secs / minSecs})`
    return `Duration::from_secs(${secs})`
  }
  const unitEntries = Object.entries(sdk.units)
    .map(([unit, secs]) => `    (${rustString(unit)}, ${durationExpr(secs)}),`)
    .join('\n')
  const entrypointEntries = sdk.entrypoint
    .map((part) => `    ${rustString(part)},`)
    .join('\n')
  return [
    `// ${licenceTag}: Apache-2.0`,
    '// Generated by sdk/rust/generate.ts.',
    '//! Generated SDK, kernel, and native tool contract constants plus the wasm Git bridge script.',
    '',
    'use std::time::Duration;',
    '',
    `pub(crate) const STDIN_BYTES: usize = ${sdk.stdinBytes};`,
    `pub(crate) const GUEST_FRAME_BYTES: usize = ${sdk.guestFrameBytes};`,
    `pub(crate) const ARCHIVE_BYTES: u64 = ${sdk.archiveBytes};`,
    `pub(crate) const ARCHIVE_ENTRIES: usize = ${sdk.archiveEntries};`,
    `pub(crate) const AGENT_VERSION: u64 = ${sdk.agentVersion};`,
    `pub(crate) const SECOND_MS: u64 = ${sdk.secondMs};`,
    `pub(crate) const CAPTURE_BYTES: usize = ${sdk.captureBytes};`,
    `pub(crate) const LOG_PROCESS: &str = ${rustString(sdk.logProcess)};`,
    `pub(crate) const TOKEN_RENEW_BEFORE_SECONDS: u64 = ${sdk.tokenRenewBeforeSeconds};`,
    `pub(crate) const GIT_TIMEOUT_SECONDS: u64 = ${sdk.gitTimeoutSeconds};`,
    `pub(crate) const TEMPLATE_STEP_TIMEOUT_SECONDS: u64 = ${sdk.templateStepTimeoutSeconds};`,
    `pub(crate) const RUN_TIMEOUT_SECONDS: u64 = ${sdk.runTimeoutSeconds};`,
    `pub(crate) const KERNELS_VERSION: u64 = ${kernels.version};`,
    `pub(crate) const TOOLS_VERSION: u64 = ${tools.version};`,
    '',
    'pub(crate) const DURATION_UNITS: &[(&str, Duration)] = &[',
    unitEntries,
    '];',
    '',
    'pub(crate) const DEFAULT_ENTRYPOINT: &[&str] = &[',
    entrypointEntries,
    '];',
    '',
    `pub(crate) const GIT_PROXY_SOURCE: &str = ${rustRawString(gitProxySource)};`,
    '',
  ].join('\n')
}

function generateMod(): string {
  return [
    `// ${licenceTag}: Apache-2.0`,
    '// Generated by sdk/rust/generate.ts.',
    '//! Generated wire models and contract constants. Never hand-edit; run `bun sdk/rust/generate.ts generate`.',
    '//!',
    '//! Parts (`generated/`): `api.rs` holds core public API models; `operations.rs` holds process,',
    '//! SSH, webhook and template models; `agent.rs` holds agent-only models; `defaults.rs` holds',
    '//! contract budgets, duration units and the wasm Git bridge source.',
    '',
    'pub mod agent;',
    'pub mod api;',
    'pub(crate) mod defaults;',
    'pub mod operations;',
    '',
  ].join('\n')
}

const targets: Array<[URL, string]> = [
  [new URL('./src/generated.rs', import.meta.url), generateMod()],
  [new URL('./src/generated/api.rs', import.meta.url), generateApiCore()],
  [
    new URL('./src/generated/operations.rs', import.meta.url),
    generateApiOperations(),
  ],
  [new URL('./src/generated/agent.rs', import.meta.url), generateAgent()],
  [new URL('./src/generated/defaults.rs', import.meta.url), generateDefaults()],
]

mkdirSync(new URL('./src/generated/', import.meta.url), { recursive: true })
for (const [path, content] of targets) {
  if (mode === 'generate') {
    writeFileSync(path, content)
  } else if (readFileSync(path, 'utf8') !== content) {
    throw new Error(`Rust SDK generation drift: ${path.pathname}`)
  }
}
console.log(`Rust SDK types and defaults: ${mode}`)
