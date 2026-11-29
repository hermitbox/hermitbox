// SPDX-License-Identifier: AGPL-3.0-only
/** Runtime starters install and use the upstream engine for test, build and watched serving. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['bun', 'deno']) {
  test(`${name} installs an integrity-locked runtime for Linux on both architectures`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing runtime project')
    const lock = JSON.parse(plan.files['package-lock.json'])
    const manifest = JSON.parse(plan.files['package.json'])
    expect(lock.packages[`node_modules/${name}`].version).toBe(
      manifest.dependencies[name],
    )
    const bins =
      name === 'bun'
        ? ['@oven/bun-linux-x64', '@oven/bun-linux-aarch64']
        : ['@deno/linux-x64-glibc', '@deno/linux-arm64-glibc']
    for (const bin of bins)
      expect(lock.packages[`node_modules/${bin}`].integrity).toMatch(/^sha512-/)
    expect(manifest.scripts.dev).toContain(name)
    expect(plan.files['app.ts']).toContain('Ready to edit')
    expect(plan.preview?.port).toBe(3000)
  })
}
