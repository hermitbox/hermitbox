// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Lays out the CLI's npm packages from a release's binaries: one package per
 * platform holding its binary, and `@hermitbox/cli`, whose `hermitbox` command
 * runs the one npm installed for the machine. release.yml publishes what this
 * writes. It is not for building the binaries or for publishing.
 *
 *   bun cli/npm/packages.ts VERSION OUT linux-x64=PATH linux-arm64=PATH
 */
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Each platform's package, by the npm `os` and `cpu` it installs on. */
export const platforms = {
  'linux-x64': { os: 'linux', cpu: 'x64', title: 'Linux x64' },
  'linux-arm64': { os: 'linux', cpu: 'arm64', title: 'Linux arm64' },
} as const
export type Platform = keyof typeof platforms

const scope = '@hermitbox'
const executable = 0o755
const shared = {
  license: 'AGPL-3.0-only',
  homepage: 'https://hermitbox.dev',
  repository: {
    type: 'git',
    url: 'git+https://github.com/hermitbox/hermitbox.git',
    directory: 'cli',
  },
}

export const packageName = (platform: Platform) => `${scope}/cli-${platform}`

function write(dir: string, manifest: object, readme: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  writeFileSync(join(dir, 'README.md'), readme)
}

/** Writes OUT/cli-<platform>/ for each binary and OUT/cli/, the launcher. */
export function layOut(
  version: string,
  binaries: Record<Platform, string>,
  out: string,
) {
  for (const [platform, { os, cpu, title }] of Object.entries(platforms)) {
    const dir = join(out, `cli-${platform}`)
    const name = packageName(platform as Platform)
    write(
      dir,
      {
        name,
        version,
        description: `The hermitbox CLI's binary for ${title}`,
        ...shared,
        os: [os],
        cpu: [cpu],
        files: ['hermitbox'],
      },
      `# ${name}\n\nThe hermitbox CLI's binary for ${title}. Install \`${scope}/cli\`, which runs it.\n`,
    )
    copyFileSync(binaries[platform as Platform], join(dir, 'hermitbox'))
    chmodSync(join(dir, 'hermitbox'), executable)
  }
  const dir = join(out, 'cli')
  write(
    dir,
    {
      name: `${scope}/cli`,
      version,
      description:
        'The hermitbox CLI: sandboxes on your own Linux hosts, and an MCP server for your agents',
      ...shared,
      type: 'module',
      bin: { hermitbox: 'hermitbox.js' },
      files: ['hermitbox.js'],
      optionalDependencies: Object.fromEntries(
        Object.keys(platforms).map((platform) => [
          packageName(platform as Platform),
          version,
        ]),
      ),
    },
    `# ${scope}/cli\n\nThe hermitbox CLI, for Linux on x64 and arm64.\n\n\`\`\`sh\nnpx ${scope}/cli --help\nnpx ${scope}/cli mcp\n\`\`\`\n\nThe documentation is at https://docs.hermitbox.dev.\n`,
  )
  copyFileSync(
    new URL('hermitbox.js', import.meta.url),
    join(dir, 'hermitbox.js'),
  )
  chmodSync(join(dir, 'hermitbox.js'), executable)
}

if (import.meta.main) {
  const [version, out, ...pairs] = process.argv.slice(2)
  const binaries = Object.fromEntries(pairs.map((pair) => pair.split('=', 2)))
  const missing = Object.keys(platforms).filter((p) => !binaries[p])
  if (!version || !out || missing.length) {
    console.error(
      'usage: bun cli/npm/packages.ts VERSION OUT linux-x64=PATH linux-arm64=PATH',
    )
    process.exit(1)
  }
  layOut(version, binaries as Record<Platform, string>, out)
}
