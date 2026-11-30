// SPDX-License-Identifier: AGPL-3.0-only
/** Native runtime starters are permitted on ordinary server installs and check their own projects. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

for (const [name, editable] of Object.entries({
  go: 'main.go',
  ruby: 'message.rb',
  php: 'public/index.php',
  java: 'Main.java',
  dotnet: 'Program.cs',
  aspnet: 'Program.cs',
})) {
  test(`${name} starts a pinned native-runtime project`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files || !plan.from) throw new Error('Missing native project')
    expect(plan.from).toMatch(/@sha256:[0-9a-f]{64}$/)
    expect(defaultAllowedImages(false)).toContain(plan.from)
    expect(plan.files[editable]).toContain('Ready to edit')
    expect(plan.files['AGENTS.md']).toContain(editable)
    expect(plan.run?.length).toBeGreaterThan(0)
    expect(plan.ready).toBeString()
    expect(plan.preview?.port).toBe(3000)
    expect(plan.units).toBeUndefined()
    // NuGet writes under HOME, which the workload user can't write by default.
    if (name === 'dotnet' || name === 'aspnet') {
      expect(plan.env?.HOME).toBe('/data')
      expect(plan.start).toBe('exec sh dev.sh')
      expect(plan.files['dev.sh']).toContain('watch_build')
      expect(plan.files['scripts/watch-build.sh']).toBeString()
    }
  })
}
