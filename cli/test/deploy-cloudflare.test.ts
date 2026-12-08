// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tests for `hermitbox deploy cloudflare`: argument validation, `--check`
 * dry-run plans, Wrangler template staging, interactive `wrangler login`
 * vs `CLOUDFLARE_API_TOKEN`, R2 bucket fallback, atomic secret upload via
 * `--secrets-file`, secret redaction, `/healthz` readiness polling, client
 * credential persistence, and real `wrangler deploy --dry-run`.
 *
 * Does not deploy a live Worker to a remote Cloudflare account.
 */

import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { clientConfigPath, readClientConfig } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { CLOUDFLARE_MANAGED_IMAGE } from '../../integrations/cloudflare/src/capabilities.ts'
import {
  buildInstallEnv,
  type CommandResult,
  deploy,
  extractWorkersDevUrl,
  persistedSecretsPath,
  READY_IN_A_ROW,
  removalCommands,
  renderWranglerConfig,
  waitForHealthz,
} from '../src/deploy-cloudflare.ts'
import {
  CLOUDFLARE_TEMPLATE_FILES,
  packCloudflareTemplate,
} from '../src/deploy-cloudflare-pack.ts'

function withTempSandbox(fn: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'hermitbox-deploy-cf-'))
  return fn(root).finally(() => rmSync(root, { recursive: true, force: true }))
}

function preinstalledNodeModules(stageDir: string) {
  const target = join(stageDir, 'node_modules', '@cloudflare', 'containers')
  mkdirSync(target, { recursive: true })
  const binDir = join(stageDir, 'node_modules', '.bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'wrangler'), '#!/bin/sh\n', { mode: 0o755 })
}

describe('hermitbox deploy cloudflare', () => {
  test('--check returns plan without writing files or calling Cloudflare', async () => {
    await withTempSandbox(async (root) => {
      const stageDir = join(root, 'stage')
      let ran = false
      const plan = await deploy(['cloudflare', '--dir', stageDir, '--check'], {
        env: { HOME: root, XDG_CONFIG_HOME: join(root, 'cfg') },
        run: async () => {
          ran = true
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        fetcher: (async () => {
          ran = true
          return new Response('ok')
        }) as unknown as typeof fetch,
      })

      expect(ran).toBe(false)
      expect(existsSync(stageDir)).toBe(false)
      expect(plan).toMatchObject({
        target: 'cloudflare',
        workerName: 'hermitbox',
        dir: stageDir,
        image: CLOUDFLARE_MANAGED_IMAGE,
        saveConfig: true,
        changes: false,
      })
    })
  })

  test('rejects invalid verb, flags, worker names, domains, and symlinked Dockerfiles', async () => {
    await withTempSandbox(async (root) => {
      await expect(deploy([])).rejects.toThrow(
        'Usage: hermitbox deploy cloudflare',
      )
      await expect(deploy(['aws'])).rejects.toThrow(
        'Usage: hermitbox deploy cloudflare',
      )
      await expect(deploy(['cloudflare', '--bogus'])).rejects.toThrow(
        'Usage: hermitbox deploy cloudflare',
      )
      await expect(
        deploy(['cloudflare', '--name', 'Bad_Name']),
      ).rejects.toThrow('Invalid Cloudflare Worker name')
      await expect(
        deploy(['cloudflare', '--domain', 'https://cf.example.test']),
      ).rejects.toThrow('--domain must be a bare DNS hostname')

      const realDockerfile = join(root, 'RealDockerfile')
      writeFileSync(realDockerfile, 'FROM node:22-bookworm-slim\n')
      const linkedDockerfile = join(root, 'LinkDockerfile')
      symlinkSync(realDockerfile, linkedDockerfile)
      await expect(
        deploy(['cloudflare', '--dockerfile', linkedDockerfile]),
      ).rejects.toThrow('Dockerfile must be a regular file')
    })
  })

  test('runs wrangler login when unauthenticated, uploads secrets via --secrets-file, polls healthz, and saves client config', async () => {
    await withTempSandbox(async (root) => {
      const cfgHome = join(root, 'cfg')
      const stageDir = join(root, 'stage')
      preinstalledNodeModules(stageDir)

      const calls: Array<{
        cmd: string[]
        interactive?: boolean
        secretsFile?: string
        secretsSeen?: Record<string, string>
      }> = []
      let healthzHits = 0
      const env = { HOME: root, XDG_CONFIG_HOME: cfgHome }

      const result = await deploy(
        ['cloudflare', '--name', 'hermitbox-test', '--dir', stageDir],
        {
          env,
          hasCommand: () => true,
          run: async (command, options): Promise<CommandResult> => {
            const entry: {
              cmd: string[]
              interactive?: boolean
              secretsFile?: string
              secretsSeen?: Record<string, string>
            } = {
              cmd: command,
              interactive: options.interactive,
            }
            const sfIdx = command.indexOf('--secrets-file')
            if (sfIdx >= 0) {
              const sfPath = command[sfIdx + 1] ?? ''
              entry.secretsFile = sfPath
              const relToStage = relative(
                realpathSync(stageDir),
                realpathSync(sfPath),
              )
              expect(
                relToStage.startsWith('..') || isAbsolute(relToStage),
              ).toBe(true)
              expect(lstatSync(sfPath).mode & 0o777).toBe(0o600)
              expect(
                readdirSync(stageDir).some(
                  (f) =>
                    f === '.hermitbox-secrets.json' ||
                    f.startsWith('.deploy-secrets-'),
                ),
              ).toBe(false)
              entry.secretsSeen = JSON.parse(readFileSync(sfPath, 'utf8'))
            }
            calls.push(entry)

            const joined = command.join(' ')
            if (joined.includes('whoami')) {
              return {
                exitCode: 1,
                stdout: '',
                stderr: 'You are not authenticated',
              }
            }
            if (joined.includes('login')) {
              return {
                exitCode: 0,
                stdout: 'Successfully logged in.',
                stderr: '',
              }
            }
            if (joined.includes('r2 bucket create')) {
              return {
                exitCode: 0,
                stdout: 'Created bucket hermitbox-test-snapshots',
                stderr: '',
              }
            }
            if (joined.includes('deploy')) {
              return {
                exitCode: 0,
                stdout:
                  'Published hermitbox-test\n  https://hermitbox-test.example-acct.workers.dev\n',
                stderr: '',
              }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
          fetcher: (async (url: string | URL | Request) => {
            expect(String(url)).toBe(
              'https://hermitbox-test.example-acct.workers.dev/healthz',
            )
            healthzHits += 1
            if (healthzHits === 1) {
              return new Response('warming', {
                status: StatusCodes.SERVICE_UNAVAILABLE,
              })
            }
            return Response.json(
              { status: 'ok', backend: 'cloudflare' },
              { status: StatusCodes.OK },
            )
          }) as unknown as typeof fetch,
          sleep: async () => undefined,
        },
      )

      expect(calls.map((c) => c.cmd.slice(1).join(' '))).toEqual([
        'whoami',
        'login',
        'r2 bucket create hermitbox-test-snapshots',
        expect.stringMatching(/^deploy --secrets-file /),
      ])
      expect(calls[1]?.interactive).toBe(true)

      const deploySecrets = calls[3]?.secretsSeen
      expect(deploySecrets?.HERMITBOX_API_KEY).toBeString()
      expect(deploySecrets?.HERMITBOX_TOKEN_SECRET).toBeString()
      expect(deploySecrets?.HERMITBOX_API_KEY).not.toBe(
        deploySecrets?.HERMITBOX_TOKEN_SECRET,
      )
      expect(existsSync(calls[3]?.secretsFile ?? '')).toBe(false)

      // No secret files ever sit inside the Docker build context; .dockerignore also excludes them.
      const stagedFiles = readdirSync(stageDir)
      expect(
        stagedFiles.some(
          (f) =>
            f === '.hermitbox-secrets.json' || f.startsWith('.deploy-secrets-'),
        ),
      ).toBe(false)
      const dockerignore = readFileSync(join(stageDir, '.dockerignore'), 'utf8')
      expect(dockerignore).toContain('.hermitbox-secrets.json')
      expect(dockerignore).toContain('.deploy-secrets-*')

      const stateSecretsDir = join(
        realpathSync(root),
        '.local',
        'state',
        'hermitbox',
        'deploy',
        'cloudflare',
      )
      expect(lstatSync(stateSecretsDir).mode & 0o777).toBe(0o700)
      const persistedPath = persistedSecretsPath(
        stateSecretsDir,
        stageDir,
        'hermitbox-test',
      )
      expect(lstatSync(persistedPath).mode & 0o777).toBe(0o600)

      // Result never exposes secrets; client config saves url + HERMITBOX_API_KEY.
      const summaryText = JSON.stringify(result)
      expect(summaryText).not.toContain(deploySecrets?.HERMITBOX_API_KEY ?? '')
      expect(summaryText).not.toContain(
        deploySecrets?.HERMITBOX_TOKEN_SECRET ?? '',
      )
      expect(result).toMatchObject({
        target: 'cloudflare',
        workerName: 'hermitbox-test',
        url: 'https://hermitbox-test.example-acct.workers.dev',
        snapshots: true,
        savedConfig: true,
      })

      const saved = readClientConfig(clientConfigPath(env))
      expect(deploySecrets?.HERMITBOX_API_KEY).toBeTruthy()
      expect(saved).toEqual({
        url: 'https://hermitbox-test.example-acct.workers.dev',
        key: deploySecrets?.HERMITBOX_API_KEY ?? '',
      })
      expect(healthzHits).toBe(1 + READY_IN_A_ROW)
      expect(result).toMatchObject({
        remove: [
          'npx wrangler delete',
          'npx wrangler containers list',
          'npx wrangler containers delete <id of hermitbox-sandbox>',
          'npx wrangler r2 bucket delete hermitbox-test-snapshots',
        ],
      })
    })
  })

  test('skips login with CLOUDFLARE_API_TOKEN, customizes --domain and --dockerfile, and handles disabled R2', async () => {
    await withTempSandbox(async (root) => {
      const stageDir = join(root, 'custom-stage')
      preinstalledNodeModules(stageDir)
      const customDockerPath = join(root, 'Custom.Dockerfile')
      const customDockerText = 'FROM node:22-bookworm-slim\nRUN echo custom\n'
      writeFileSync(customDockerPath, customDockerText)

      const seenCommands: string[] = []
      const secretToken = 'cf-api-token-never-returned'
      const firstResult = await deploy(
        [
          'cloudflare',
          '--name',
          'hb-edge',
          '--domain',
          'Sandbox.Example.Test',
          '--dockerfile',
          customDockerPath,
          '--dir',
          stageDir,
          '--no-save-config',
        ],
        {
          env: {
            HOME: root,
            XDG_CONFIG_HOME: join(root, 'cfg'),
            CLOUDFLARE_API_TOKEN: secretToken,
          },
          run: async (command, options) => {
            expect(options.env.CLOUDFLARE_API_TOKEN).toBe(secretToken)
            expect(options.env.WRANGLER_SEND_METRICS).toBe('false')
            seenCommands.push(command.join(' '))
            if (command.includes('r2')) {
              return {
                exitCode: 1,
                stdout: '',
                stderr:
                  'Please enable R2 through the Cloudflare Dashboard (code: 10042)',
              }
            }
            return { exitCode: 0, stdout: 'Deployed', stderr: '' }
          },
          fetcher: (async (url: string | URL | Request) => {
            expect(String(url)).toBe('https://sandbox.example.test/healthz')
            return Response.json({ status: 'ok' }, { status: StatusCodes.OK })
          }) as unknown as typeof fetch,
          sleep: async () => undefined,
        },
      )

      expect(seenCommands.some((c) => c.includes('whoami'))).toBe(false)
      expect(seenCommands.some((c) => c.includes('login'))).toBe(false)
      expect(JSON.stringify(firstResult)).not.toContain(secretToken)
      expect(firstResult).toMatchObject({
        target: 'cloudflare',
        workerName: 'hb-edge',
        url: 'https://sandbox.example.test',
        image: 'custom-dockerfile',
        snapshots: false,
        savedConfig: false,
      })
      expect(
        'snapshotsNote' in firstResult ? firstResult.snapshotsNote : undefined,
      ).toContain('R2 is not enabled')

      const writtenConfig = JSON.parse(
        readFileSync(join(stageDir, 'wrangler.jsonc'), 'utf8'),
      )
      expect(writtenConfig.r2_buckets).toBeUndefined()
      expect(writtenConfig.routes).toEqual([
        { pattern: 'sandbox.example.test', custom_domain: true },
      ])
      expect(writtenConfig.vars.HERMITBOX_EDGE_DOMAIN).toBe(
        'sandbox.example.test',
      )
      expect(writtenConfig.vars.HERMITBOX_PUBLIC_ORIGIN).toBe(
        'https://sandbox.example.test',
      )
      expect(writtenConfig.vars.HERMITBOX_CONTAINER_IMAGES).toBeUndefined()
      expect(writtenConfig.containers[0].images).toEqual({
        default: { dockerfile: './Dockerfile' },
      })
      expect(readFileSync(join(stageDir, 'Dockerfile'), 'utf8')).toBe(
        customDockerText,
      )
      expect(
        readClientConfig(
          clientConfigPath({ HOME: root, XDG_CONFIG_HOME: join(root, 'cfg') }),
        ),
      ).toBeUndefined()

      // Re-deploying reuses existing secrets outside the build context instead of rotating keys.
      const stateSecretsDir = join(
        realpathSync(root),
        '.local',
        'state',
        'hermitbox',
        'deploy',
        'cloudflare',
      )
      const persistedPath = persistedSecretsPath(
        stateSecretsDir,
        stageDir,
        'hb-edge',
      )
      const firstSecrets = readFileSync(persistedPath, 'utf8')
      expect(existsSync(join(stageDir, '.hermitbox-secrets.json'))).toBe(false)
      await deploy(
        [
          'cloudflare',
          '--name',
          'hb-edge',
          '--domain',
          'sandbox.example.test',
          '--dir',
          stageDir,
          '--no-save-config',
        ],
        {
          env: {
            HOME: root,
            XDG_CONFIG_HOME: join(root, 'cfg'),
            CLOUDFLARE_API_TOKEN: secretToken,
          },
          run: async () => ({ exitCode: 0, stdout: 'Deployed', stderr: '' }),
          fetcher: (async () =>
            Response.json(
              { status: 'ok' },
              { status: StatusCodes.OK },
            )) as unknown as typeof fetch,
          sleep: async () => undefined,
        },
      )
      expect(readFileSync(persistedPath, 'utf8')).toBe(firstSecrets)
      expect(existsSync(join(stageDir, '.hermitbox-secrets.json'))).toBe(false)
    })
  })

  test('refuses --dir overlapping Hermitbox state or config directories', async () => {
    await withTempSandbox(async (root) => {
      const cfgHome = join(root, 'cfg')
      const stateHome = join(root, 'state')
      const env = {
        HOME: root,
        XDG_CONFIG_HOME: cfgHome,
        XDG_STATE_HOME: stateHome,
      }
      for (const badDir of [
        root,
        join(stateHome, 'hermitbox', 'deploy', 'cloudflare'),
        join(cfgHome, 'hermitbox'),
      ]) {
        await expect(
          deploy(['cloudflare', '--dir', badDir, '--check'], { env }),
        ).rejects.toThrow('overlaps Hermitbox credentials')
      }
    })
  })

  test('migrates and deletes legacy .hermitbox-secrets.json before invoking Wrangler deploy', async () => {
    await withTempSandbox(async (root) => {
      const stageDir = join(root, 'stage')
      preinstalledNodeModules(stageDir)
      const legacySecrets = {
        HERMITBOX_API_KEY: 'legacy-api-key',
        HERMITBOX_TOKEN_SECRET: 'legacy-token-secret',
      }
      writeFileSync(
        join(stageDir, '.hermitbox-secrets.json'),
        JSON.stringify(legacySecrets),
      )

      let uploaded: Record<string, string> | undefined
      await deploy(
        [
          'cloudflare',
          '--name',
          'legacy-box',
          '--dir',
          stageDir,
          '--no-save-config',
        ],
        {
          env: {
            HOME: root,
            XDG_CONFIG_HOME: join(root, 'cfg'),
            CLOUDFLARE_API_TOKEN: 'cf-token',
          },
          run: async (command) => {
            if (command.includes('deploy')) {
              expect(
                existsSync(join(stageDir, '.hermitbox-secrets.json')),
              ).toBe(false)
              const sfIdx = command.indexOf('--secrets-file')
              const sfPath = command[sfIdx + 1] ?? ''
              uploaded = JSON.parse(readFileSync(sfPath, 'utf8'))
              return {
                exitCode: 0,
                stdout: 'https://legacy-box.demo.workers.dev\n',
                stderr: '',
              }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
          fetcher: (async () =>
            Response.json(
              { status: 'ok' },
              { status: StatusCodes.OK },
            )) as unknown as typeof fetch,
          sleep: async () => undefined,
        },
      )

      expect(uploaded).toEqual(legacySecrets)
      expect(existsSync(join(stageDir, '.hermitbox-secrets.json'))).toBe(false)
    })
  })

  test('extractWorkersDevUrl selects matching worker subdomain URL', () => {
    expect(
      extractWorkersDevUrl(
        'See https://developers.cloudflare.com/workers/\nUploaded hermitbox\n  https://hermitbox.demo-acct.workers.dev\n',
        'hermitbox',
      ),
    ).toBe('https://hermitbox.demo-acct.workers.dev')
    expect(
      extractWorkersDevUrl(
        'See https://developers.cloudflare.com',
        'hermitbox',
      ),
    ).toBeUndefined()
  })

  test('staged template passes real wrangler deploy --dry-run', async () => {
    await withTempSandbox(async (root) => {
      const templateRaw = readFileSync(
        new URL(
          '../../deploy/platforms/cloudflare/wrangler.jsonc',
          import.meta.url,
        ),
        'utf8',
      )
      const workerScript = readFileSync(
        new URL(
          '../../deploy/platforms/cloudflare/generated/worker.mjs',
          import.meta.url,
        ),
        'utf8',
      )
      const pkg = readFileSync(
        new URL(
          '../../deploy/platforms/cloudflare/package.json',
          import.meta.url,
        ),
        'utf8',
      )
      mkdirSync(join(root, 'generated'), { recursive: true })
      writeFileSync(join(root, 'package.json'), pkg)
      writeFileSync(join(root, 'generated', 'worker.mjs'), workerScript)
      writeFileSync(
        join(root, 'wrangler.jsonc'),
        renderWranglerConfig(templateRaw, {
          workerName: 'hermitbox-dryrun',
          domain: 'dryrun.example.test',
          customDockerfile: false,
          includeR2: true,
        }),
      )
      symlinkSync(
        new URL('../../integrations/cloudflare/node_modules', import.meta.url)
          .pathname,
        join(root, 'node_modules'),
      )

      const wranglerBin = join(root, 'node_modules', '.bin', 'wrangler')
      const outDir = join(root, 'out')
      const dry = Bun.spawnSync(
        [wranglerBin, 'deploy', '--dry-run', '--outdir', outDir],
        {
          cwd: root,
          env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      expect(dry.exitCode).toBe(0)
      const outText = `${dry.stdout.toString()}\n${dry.stderr.toString()}`
      expect(outText).toContain('HermitboxControl')
      expect(outText).toContain('HermitboxContainer (durable_object)')
      expect(outText).toContain('hermitbox-dryrun-snapshots')
    })
  })

  test('packCloudflareTemplate packs every template file and refuses symlinks', async () => {
    const packed = packCloudflareTemplate()
    expect(packed.map((file) => file.path)).toEqual([
      ...CLOUDFLARE_TEMPLATE_FILES,
    ])

    await withTempSandbox(async (root) => {
      const outside = join(root, 'outside.txt')
      writeFileSync(outside, 'secret')
      const dir = join(root, 'template')
      mkdirSync(join(dir, 'generated'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), '{}')
      writeFileSync(join(dir, 'bun.lock'), '{}')
      writeFileSync(join(dir, 'package-lock.json'), '{}')
      writeFileSync(join(dir, 'wrangler.jsonc'), '{}')
      writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
      symlinkSync(outside, join(dir, 'generated', 'worker.mjs'))
      expect(() => packCloudflareTemplate(dir)).toThrow(
        'Cloudflare template path is a symbolic link: deploy/platforms/cloudflare/generated/worker.mjs',
      )
    })
  })

  test('Dockerfile and host-bundle cache key cover every file deploy cloudflare reads', () => {
    const repoRoot = new URL('../..', import.meta.url).pathname
    const sources: string[] = []
    let inStage = false
    for (const line of readFileSync(join(repoRoot, 'Dockerfile'), 'utf8')
      .replaceAll('\\\n', ' ')
      .split('\n')) {
      if (line.startsWith('FROM '))
        inStage = /\bAS javascript$/.test(line.trim())
      else if (
        inStage &&
        line.startsWith('COPY ') &&
        !line.includes('--from')
      ) {
        const words = line.trim().split(/\s+/).slice(1)
        const target = words.at(-1) as string
        for (const source of words.slice(0, -1)) {
          const kept =
            target === source ||
            (target.endsWith('/') &&
              `${target}${source.split('/').at(-1)}` === source) ||
            (target === './' && !source.includes('/'))
          expect(kept, line).toBe(true)
          sources.push(source)
        }
      }
    }

    const required = [
      'integrations/cloudflare/package.json',
      'integrations/cloudflare/src/capabilities.ts',
      ...CLOUDFLARE_TEMPLATE_FILES.map(
        (file) => `deploy/platforms/cloudflare/${file}`,
      ),
    ]
    const coveredBy = (paths: string[]) =>
      required.filter(
        (needed) =>
          !paths.some(
            (at) =>
              needed === at ||
              needed.startsWith(`${at}/`) ||
              new Bun.Glob(at).match(needed),
          ),
      )
    expect(coveredBy(sources)).toEqual([])

    const script = readFileSync(
      join(repoRoot, 'scripts/build-artifact-cache.py'),
      'utf8',
    )
    const block = script.match(/'host-bundle': \{\s*'paths': \[([^\]]*)\]/)?.[1]
    const keyed = [
      ...(block ?? '').replace(/#.*$/gm, '').matchAll(/'([^']+)'/g),
    ].map((match) => match[1] as string)
    expect(keyed.length).toBeGreaterThan(0)
    expect(coveredBy(keyed)).toEqual([])
  })

  test('buildInstallEnv strips credentials while preserving registry operational vars', () => {
    const clean = buildInstallEnv({
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/user',
      HTTPS_PROXY: 'http://proxy.internal:8080',
      SSL_CERT_FILE: '/etc/ssl/cert.pem',
      CLOUDFLARE_API_TOKEN: 'cf-secret',
      CLOUDFLARE_ACCOUNT_ID: 'acct-123',
      HERMITBOX_API_KEY: 'hb-secret',
      HERMITBOX_OPERATOR_TOKEN: 'op-secret',
      GITHUB_TOKEN: 'gh-secret',
      NPM_TOKEN: 'npm-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
    })
    expect(clean).toEqual({
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/user',
      HTTPS_PROXY: 'http://proxy.internal:8080',
      SSL_CERT_FILE: '/etc/ssl/cert.pem',
    })
  })

  test('fresh install uses frozen lockfile with --ignore-scripts and strips secrets from install env (bun and npm fallback)', async () => {
    await withTempSandbox(async (root) => {
      for (const tool of ['bun', 'npm'] as const) {
        const stageDir = join(root, `stage-${tool}`)
        const recorded: Array<{
          cmd: string[]
          env: Record<string, string | undefined>
        }> = []

        await deploy(
          [
            'cloudflare',
            '--name',
            `fresh-${tool}`,
            '--dir',
            stageDir,
            '--no-save-config',
          ],
          {
            env: {
              HOME: root,
              XDG_CONFIG_HOME: join(root, 'cfg'),
              PATH: process.env.PATH,
              HTTPS_PROXY: 'http://proxy.internal:3128',
              CLOUDFLARE_API_TOKEN: 'cf-top-secret',
              CLOUDFLARE_ACCOUNT_ID: 'acct-id',
              HERMITBOX_API_KEY: 'hb-api-secret',
              AWS_SECRET_ACCESS_KEY: 'aws-secret',
            },
            hasCommand: (name) => name === tool,
            run: async (command, options) => {
              recorded.push({ cmd: command, env: options.env })
              if (command[0] === 'bun' || command[0] === 'npm') {
                preinstalledNodeModules(stageDir)
                return { exitCode: 0, stdout: 'installed', stderr: '' }
              }
              if (command.includes('deploy')) {
                return {
                  exitCode: 0,
                  stdout: `https://fresh-${tool}.example-acct.workers.dev\n`,
                  stderr: '',
                }
              }
              return { exitCode: 0, stdout: '', stderr: '' }
            },
            fetcher: (async () =>
              Response.json(
                { status: 'ok' },
                { status: StatusCodes.OK },
              )) as unknown as typeof fetch,
            sleep: async () => undefined,
          },
        )

        expect(existsSync(join(stageDir, 'bun.lock'))).toBe(true)
        expect(existsSync(join(stageDir, 'package-lock.json'))).toBe(true)

        const installCall = recorded[0]
        expect(installCall?.cmd).toEqual(
          tool === 'bun'
            ? ['bun', 'install', '--frozen-lockfile', '--ignore-scripts']
            : ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
        )
        expect(installCall?.env.CLOUDFLARE_API_TOKEN).toBeUndefined()
        expect(installCall?.env.CLOUDFLARE_ACCOUNT_ID).toBeUndefined()
        expect(installCall?.env.HERMITBOX_API_KEY).toBeUndefined()
        expect(installCall?.env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
        expect(installCall?.env.HOME).toBe(root)
        expect(installCall?.env.HTTPS_PROXY).toBe('http://proxy.internal:3128')

        const deployCall = recorded.find((c) => c.cmd.includes('deploy'))
        expect(deployCall?.env.CLOUDFLARE_API_TOKEN).toBe('cf-top-secret')
      }
    })
  })

  test('waits out workers.dev answering error code 1042 between the Worker answers', async () => {
    // What workers.dev did for a few seconds after a fresh deploy: Cloudflare's
    // plain-text 1042 mixed with the Worker's JSON.
    const answers = ['1042', 'ok', '1042', 'ok', 'ok', '1042', 'ok', '1042']
    let hits = 0
    const progress: string[] = []
    await waitForHealthz('https://hermitbox-test.example-acct.workers.dev', {
      fetcher: (async () => {
        const answer = answers[hits] ?? 'ok'
        hits += 1
        return answer === 'ok'
          ? Response.json({ status: 'ok', backend: 'cloudflare' })
          : new Response('error code: 1042', {
              status: StatusCodes.NOT_FOUND,
            })
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      now: () => 0,
      onProgress: (line) => progress.push(line),
    })
    expect(hits).toBe(answers.length + READY_IN_A_ROW)
    expect(progress.some((line) => line.includes('error code: 1042'))).toBe(
      true,
    )
  })

  test('lists the Container application among the steps that remove a deploy', () => {
    const template = JSON.stringify({
      name: 'hermitbox',
      containers: [{ name: 'hermitbox-sandbox', class_name: 'X' }],
    })
    expect(removalCommands(template, 'boxes', false)).toEqual([
      'npx wrangler delete',
      'npx wrangler containers list',
      'npx wrangler containers delete <id of hermitbox-sandbox>',
    ])
  })
})
