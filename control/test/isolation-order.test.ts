// SPDX-License-Identifier: AGPL-3.0-only
/** Open tier selection uses healthy registry evidence and scoped guarantees; fixed choices never
 * fall back. These Postgres tests check control decisions, not backend confinement. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import { makeSchema } from '../src/api-schemas.ts'
import type { Guarantee } from '../src/guarantees.ts'
import { DEFAULT_IMAGE } from '../src/isolation.ts'
import { PublicModel } from '../src/public-model.ts'
import { runtimeSpec, type SandboxSpec } from '../src/sandboxes.ts'
import { SDK_DEFAULTS } from '../src/sdk-defaults.ts'
import { publicContext } from './public-context.ts'

const features = [
  'placement-epochs',
  'data-transfer',
  'local-snapshots',
  'export-exclude',
  'tier-process:agent',
  'tier-wasm:agent',
  'files',
  'tier-process',
  'tier-wasm',
  'tier-wasm:wasm-packages',
  'tier-process:separate-users',
]

async function tiers(
  c: Awaited<ReturnType<typeof publicContext>>,
  offered = features,
) {
  await c.db.execute(
    sql`UPDATE fleet_nodes SET features=${JSON.stringify(offered)}::jsonb,last_heartbeat_at=now()`,
  )
  await c.boxes.engine.refreshRegistry()
}

test('image refusal on a native-only fleet retains the owning protocol problem before compute', async () => {
  const c = await publicContext()
  try {
    for (const [tier, problem] of [
      ['process', nodeSchema['x-hermitbox-process'].imageProblem],
      ['wasm', nodeSchema['x-hermitbox-wasm'].imageProblem],
    ] as const) {
      await tiers(c, [
        ...features.filter((feature) => !feature.startsWith('tier-')),
        `tier-${tier}`,
      ])
      const before = c.nodes.calls.length
      const response = await c.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
      })
      expect(response.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
      expect((await response.json()).error.details).toContainEqual({
        field: 'image',
        problem,
      })
      expect(c.nodes.calls).toHaveLength(before)
    }
  } finally {
    await c.close()
  }
})

test('an unnamed tier chooses the first eligible tier and reports what it received', async () => {
  const c = await publicContext()
  try {
    await tiers(c)
    const made = await c.request('/sandboxes', 'POST', {})
    expect(made.status).toBe(201)
    expect((await made.json()).isolation).toBe('process')
    expect(
      (await (await c.request('/project')).json()).defaults.isolation,
    ).toBe('process')
    const ordered = new PublicModel(
      c.db,
      c.boxes,
      'sandboxes.test',
      undefined,
      ['wasm', 'process'],
    )
    const wasm = await ordered.create('default', makeSchema.parse({}))
    expect(wasm.isolation).toBe('wasm')
    const required = await ordered.create(
      'default',
      makeSchema.parse({ require: ['separate-users'] }),
    )
    expect(required.isolation).toBe('process')
    expect(required.guarantees?.['separate-users']).toBe(true)
    expect(required.guarantees?.['private-network']).toBe(false)
    const before = c.nodes.calls.length
    await expect(
      ordered.create('default', makeSchema.parse({ require: ['own-kernel'] })),
    ).rejects.toThrow('own-kernel')
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

test('a fixed deployment default refuses an unavailable tier without using another', async () => {
  const c = await publicContext()
  try {
    await tiers(
      c,
      features.filter((feature) => feature !== 'tier-process'),
    )
    const fixed = new PublicModel(
      c.db,
      c.boxes,
      'sandboxes.test',
      undefined,
      'process',
    )
    const before = c.nodes.calls.length
    await expect(
      fixed.create('default', makeSchema.parse({})),
    ).rejects.toThrow()
    expect(c.nodes.calls).toHaveLength(before)
    await tiers(c)
    await c.db.execute(sql`UPDATE fleet_nodes SET lifecycle='draining'`)
    await expect(
      c.model.create('default', makeSchema.parse({})),
    ).rejects.toThrow('No healthy node')
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

test('a declarative template retains its selected tier and refuses an invalid stored tier', async () => {
  const c = await publicContext()
  try {
    await tiers(c)
    const body = makeSchema.parse({})
    const first = await c.model.template('default', 'selected-tier', body)
    await tiers(
      c,
      features.filter((feature) => feature !== 'tier-process'),
    )
    expect((await c.model.template('default', 'selected-tier', body))?.id).toBe(
      first?.id,
    )
    const saved = await c.db.execute(
      sql`SELECT spec->>'isolation' AS tier FROM templates WHERE id=${first?.id}`,
    )
    expect(saved.rows[0]?.tier).toBe('process')
    await c.db.execute(
      sql`DELETE FROM template_copies WHERE template=${first?.id}`,
    )
    for (const invalid of [{}, { isolation: null }, { isolation: 'unknown' }]) {
      await c.db.execute(
        sql`UPDATE templates SET spec=(spec-'isolation') || ${JSON.stringify(invalid)}::jsonb WHERE id=${first?.id}`,
      )
      await c.model.warmTemplates()
      const copies = await c.db.execute(
        sql`SELECT node FROM template_copies WHERE template=${first?.id}`,
      )
      expect(copies.rows).toHaveLength(0)
      await expect(
        c.model.template('default', 'selected-tier', body),
      ).rejects.toThrow()
    }
  } finally {
    await c.close()
  }
})

test('an unnamed private-network request chooses the tier that actually supports its policy', async () => {
  const c = await publicContext()
  try {
    await tiers(c, [
      ...features,
      'tier-container',
      'tier-process:network-policy',
      'tier-process:agent',
      'tier-container:agent',
    ])
    const made = await c.request('/sandboxes', 'POST', { network: 'none' })
    expect(made.status).toBe(StatusCodes.CREATED)
    expect((await made.json()).isolation).toBe('process')
    const before = c.nodes.calls.length
    const refused = await c.request('/sandboxes', 'POST', {
      isolation: 'container',
      image: 'alpine:3.22',
      network: 'none',
    })
    expect(refused.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    const image = await c.request('/sandboxes', 'POST', {
      image: 'alpine:3.22',
      network: 'none',
    })
    expect(image.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

test('public create refuses explicit address policy on an isolated network before any node call', async () => {
  const c = await publicContext()
  try {
    await tiers(c, [
      ...features,
      'tier-process:network-policy',
      'tier-process:egress-addresses',
    ])
    const before = c.nodes.calls.length
    const rule = { prefix: '203.0.113.0/24' }
    for (const egressAddresses of [{ allow: [rule] }, { deny: [rule] }, {}]) {
      const response = await c.request('/sandboxes', 'POST', {
        isolation: 'process',
        network: 'none',
        egressAddresses,
      })
      expect(response.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
      expect((await response.json()).error.details).toContainEqual({
        field: 'egressAddresses',
        problem: expect.stringMatching(/network/i),
      })
      expect(c.nodes.calls).toHaveLength(before)
    }
  } finally {
    await c.close()
  }
})

test('a stopped create refuses an inherited address policy on an isolated network', async () => {
  const c = await publicContext()
  try {
    await tiers(c, [
      ...features,
      'tier-process:network-policy',
      'tier-process:egress-addresses',
    ])
    const source = await c.request('/sandboxes', 'POST', {
      isolation: 'process',
      egressAddresses: { deny: [{ prefix: '203.0.113.0/24' }] },
    })
    expect(source.status).toBe(StatusCodes.CREATED)
    const snapshot = await c.boxes.snapshot((await source.json()).id, 'default')
    const before = c.nodes.calls.length
    const response = await c.request('/sandboxes', 'POST', {
      snapshot: snapshot.id,
      name: 'isolated-copy',
      network: 'none',
      start: false,
    })
    expect(response.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect((await response.json()).error.details).toContainEqual({
      field: 'egressAddresses',
      problem: expect.stringMatching(/network/i),
    })
    expect(c.nodes.calls).toHaveLength(before)
    const stored = await c.db.execute(
      sql`SELECT 1 FROM sandboxes WHERE spec->>'name'='isolated-copy'`,
    )
    expect(stored.rows).toHaveLength(0)
  } finally {
    await c.close()
  }
})

test('saved isolated specs refuse an address policy instead of dropping it during conversion', () => {
  const saved: SandboxSpec = {
    image: '',
    isolation: 'process',
    network: 'none',
    resources: { memoryMb: 512 },
    storage: { mountPath: '/data', sizeGb: 1 },
  }
  const policy = { deny: [{ prefix: '203.0.113.0/24' }] }
  expect(runtimeSpec(saved)).not.toHaveProperty('egressAddresses')
  expect(runtimeSpec({ ...saved, egressAddresses: null })).not.toHaveProperty(
    'egressAddresses',
  )
  expect(
    runtimeSpec({ ...saved, network: 'internet', egressAddresses: policy })
      .egressAddresses,
  ).toEqual(policy)
  for (const egressAddresses of [policy, {}]) {
    expect(() => runtimeSpec({ ...saved, egressAddresses })).toThrow(
      /egressAddresses|address rules/i,
    )
  }
})

test('open tier selection matches the request source before applying its preference', async () => {
  const c = await publicContext()
  try {
    await tiers(c, [...features, 'tier-container', 'tier-container:agent'])
    const plain = await c.request('/sandboxes', 'POST', {})
    expect(plain.status).toBe(StatusCodes.CREATED)
    expect((await plain.json()).isolation).toBe('process')
    const processFirst = new PublicModel(
      c.db,
      c.boxes,
      'sandboxes.test',
      undefined,
      ['process', 'container', 'wasm'],
    )
    const image = await processFirst.create(
      'default',
      makeSchema.parse({ image: 'alpine:3.22' }),
    )
    expect(image.isolation).toBe('container')
    const snapshot = await c.boxes.snapshot(image.id, 'default')
    const restored = await processFirst.create(
      'default',
      makeSchema.parse({ snapshot: snapshot.id }),
    )
    expect(restored.isolation).toBe('container')
    const packages = await processFirst.create(
      'default',
      makeSchema.parse({ packages: ['python'] }),
    )
    expect(packages.isolation).toBe('wasm')
    const template = await c.model.template(
      'default',
      'source-aware',
      makeSchema.parse({}),
    )
    const saved = await c.db.execute(
      sql`SELECT spec FROM templates WHERE id=${template?.id}`,
    )
    expect((saved.rows[0]!.spec as { isolation: string }).isolation).toBe(
      'process',
    )
    const before = c.nodes.calls.length
    const fixed = new PublicModel(
      c.db,
      c.boxes,
      'sandboxes.test',
      undefined,
      'container',
    )
    await expect(fixed.create('default', makeSchema.parse({}))).rejects.toThrow(
      'Choose exactly one',
    )
    const explicit = await c.request('/sandboxes', 'POST', {
      isolation: 'container',
    })
    expect(explicit.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

// What the server preset requires of every sandbox (cli/src/up-config.ts). A root node gives all
// four on its container tier, and on its process tier all but private-network, which a process
// sandbox has only offline and reports for itself.
const SERVER_REQUIRE: Guarantee[] = [
  'private-network',
  'private-pids',
  'memory-limit',
  'cpu-limit',
]
const rootNode = [
  ...features,
  'tier-container',
  'tier-container:agent',
  ...SERVER_REQUIRE.map((name) => `tier-container:${name}`),
  ...SERVER_REQUIRE.filter((name) => name !== 'private-network').map(
    (name) => `tier-process:${name}`,
  ),
]

test('a request naming no image runs the default image where only an image tier gives the required guarantees', async () => {
  const c = await publicContext()
  try {
    await tiers(c, rootNode)
    const server = new PublicModel(
      c.db,
      c.boxes,
      'sandboxes.test',
      undefined,
      undefined,
      undefined,
      SERVER_REQUIRE,
    )
    const plain = await server.create(
      'default',
      makeSchema.parse({ name: 'plain' }),
    )
    expect(plain.isolation).toBe('container')
    expect(plain.guarantees?.['private-network']).toBe(true)
    const stored = await c.db.execute(
      sql`SELECT spec->>'image' AS image,spec->'entrypoint' AS entrypoint FROM sandboxes WHERE id=${plain.id}`,
    )
    expect(stored.rows[0]).toEqual({
      image: DEFAULT_IMAGE,
      entrypoint: SDK_DEFAULTS.entrypoint,
    })
    const entrypoint = ['sleep', 'infinity']
    const named = await server.create(
      'default',
      makeSchema.parse({ entrypoint }),
    )
    expect(named.isolation).toBe('container')
    const kept = await c.db.execute(
      sql`SELECT spec->'entrypoint' AS entrypoint FROM sandboxes WHERE id=${named.id}`,
    )
    expect(kept.rows[0]?.entrypoint).toEqual(entrypoint)
    // Without the requirements, the tier that runs without an image still wins.
    const open = await c.model.create('default', makeSchema.parse({}))
    expect(open.isolation).toBe('process')
    const before = c.nodes.calls.length
    // Packages run on wasm alone; a template is never given an image.
    await expect(
      server.create('default', makeSchema.parse({ packages: ['python'] })),
    ).rejects.toThrow('No healthy node')
    await expect(
      server.template('default', 'no-image', makeSchema.parse({})),
    ).rejects.toThrow('No healthy node')
    // No tier gives them: the refusal names them, and no sandbox runs without them.
    await tiers(
      c,
      rootNode.filter((feature) => !feature.startsWith('tier-container')),
    )
    await expect(
      server.create('default', makeSchema.parse({})),
    ).rejects.toThrow('private-network')
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

test('public create refuses a secret value in a process argument, naming only the secret', async () => {
  const c = await publicContext()
  try {
    await tiers(c, [...features, 'tier-process:processes'])
    const before = c.nodes.calls.length
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'process',
      secrets: { PG_TOKEN: 's3cret-token-value' },
      processes: [
        { name: 'bridge', command: ['run', '--token=s3cret-token-value'] },
      ],
    })
    const body = JSON.stringify(await response.json())
    expect(response.status).toBeGreaterThanOrEqual(StatusCodes.BAD_REQUEST)
    expect(body).toContain('secret PG_TOKEN')
    expect(body).not.toContain('s3cret-token-value')
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

test('public create refuses processes on the wasm tier, which runs no commands', async () => {
  const c = await publicContext()
  try {
    await tiers(c, features)
    const before = c.nodes.calls.length
    const response = await c.request('/sandboxes', 'POST', {
      isolation: 'wasm',
      processes: [{ name: 'web', command: ['node', 'server.js'] }],
    })
    expect(response.status).toBeGreaterThanOrEqual(StatusCodes.BAD_REQUEST)
    expect(JSON.stringify(await response.json())).toContain(
      'processes are unavailable on the wasm tier',
    )
    expect(c.nodes.calls).toHaveLength(before)
  } finally {
    await c.close()
  }
})

test('an open tier choice for processes takes only a tier announcing them', async () => {
  const c = await publicContext()
  try {
    await tiers(c, features)
    const before = c.nodes.calls.length
    const processes = [{ name: 'web', command: ['node', 'server.js'] }]
    const refused = await c.request('/sandboxes', 'POST', { processes })
    expect(refused.status).toBeGreaterThanOrEqual(StatusCodes.BAD_REQUEST)
    expect(JSON.stringify(await refused.json())).toContain(
      'with required features: processes',
    )
    expect(c.nodes.calls).toHaveLength(before)
    await tiers(c, [...features, 'tier-process:processes'])
    const made = await c.request('/sandboxes', 'POST', { processes })
    expect(made.status).toBe(StatusCodes.CREATED)
    expect((await made.json()).isolation).toBe('process')
  } finally {
    await c.close()
  }
})
