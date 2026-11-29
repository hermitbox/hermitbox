// SPDX-License-Identifier: AGPL-3.0-only
/** Infer a native runtime from committed metadata and apply commands only inside the imported sandbox. */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import images from '../../templates/stacks/native/images.json'
import { shellWord } from './repo-dockerfile.ts'

export async function nativeRepository(
  root: string,
  manifest: (name: string) => Promise<string | undefined>,
) {
  const exists = (name: string) => Bun.file(join(root, name)).exists()
  const [go, ruby, php, rust] = await Promise.all([
    exists('go.mod'),
    exists('Gemfile'),
    exists('public/index.php'),
    exists('Cargo.toml'),
  ])
  if (go)
    return {
      stack: 'go',
      from: images.go,
      install: 'go mod download',
      start: (await exists('main.go')) ? () => 'go run .' : undefined,
      env: {
        GOCACHE: '/data/.hermitbox/go-build',
        GOPATH: '/data/.hermitbox/go',
        GOTOOLCHAIN: 'local',
      },
    }
  if (rust) {
    const locked = (await exists('Cargo.lock')) ? ' --locked' : ''
    return {
      stack: 'rust',
      from: images.rust,
      install: `cargo build${locked}`,
      start: (await exists('src/main.rs'))
        ? () => `cargo run${locked}`
        : undefined,
      env: { CARGO_TARGET_DIR: '/data/.hermitbox/cargo-target' },
    }
  }
  if (ruby) {
    const [gemfile, lock] = await Promise.all([
      manifest('Gemfile'),
      manifest('Gemfile.lock'),
    ])
    const installed = (gem: 'puma' | 'rackup') =>
      new RegExp(`^\\s*gem\\s+['"]${gem}['"]`, 'm').test(gemfile ?? '') ||
      new RegExp(`^    ${gem} \\(`, 'm').test(lock ?? '')
    const rack = await exists('config.ru')
    const puma = rack && installed('puma')
    const rackup = rack && installed('rackup')
    return {
      stack: 'ruby',
      from: images.ruby,
      install: 'bundle install',
      start: puma
        ? (port: number) =>
            `bundle exec puma -b tcp://127.0.0.1:${port} config.ru`
        : rackup
          ? (port: number) => `bundle exec rackup -o 127.0.0.1 -p ${port}`
          : undefined,
      env: { BUNDLE_PATH: '/data/.hermitbox/bundle' },
    }
  }
  if (php)
    return {
      stack: 'php',
      from: images.php,
      requiresInstall: await exists('composer.json'),
      start: (port: number) => `php -S 127.0.0.1:${port} -t public`,
      env: {},
    }
  const pom = await manifest('pom.xml')
  const wrapper = await exists('mvnw')
  if (pom && wrapper) {
    const build = pom.replace(
      /<!--[\s\S]*?-->|<pluginManagement>[\s\S]*?<\/pluginManagement>/g,
      '',
    )
    const plugins = build.match(/<plugin>[\s\S]*?<\/plugin>/g) ?? []
    const bootPlugin = plugins.some(
      (plugin) =>
        /<groupId>\s*org\.springframework\.boot\s*<\/groupId>/.test(plugin) &&
        /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(plugin),
    )
    let spring = false
    if (bootPlugin) {
      for await (const path of new Bun.Glob(
        'src/main/{java,kotlin}/**/*.{java,kt}',
      ).scan(root)) {
        const source = await manifest(path)
        if (
          source &&
          /(?:SpringApplication\s*\.\s*run\s*\(|\brunApplication\s*<)/.test(
            source,
          )
        ) {
          spring = true
          break
        }
      }
    }
    return {
      stack: spring ? 'spring-boot' : 'java',
      from: images.java,
      install: 'sh ./mvnw -DskipTests package',
      start: spring
        ? (port: number) =>
            `sh ./mvnw spring-boot:run -Dspring-boot.run.arguments=--server.port=${port}`
        : undefined,
      env: { HOME: '/data', MAVEN_USER_HOME: '/data/.hermitbox/maven' },
    }
  }
  if (await exists('Main.java'))
    return {
      stack: 'java',
      from: images.java,
      install: 'javac Main.java',
      start: () => 'java Main',
      env: {},
    }

  const projectFiles = (await readdir(root, { withFileTypes: true })).filter(
    (file) => file.isFile() && file.name.endsWith('.csproj'),
  )
  if (projectFiles.length) {
    const single = projectFiles.length === 1
    const project = single ? await manifest(projectFiles[0].name) : undefined
    const web =
      /<Project\b[^>]*\bSdk\s*=\s*["']Microsoft\.NET\.Sdk\.Web["']/.test(
        project ?? '',
      )
    const executable =
      web ||
      /<OutputType>\s*(?:Exe|WinExe)\s*<\/OutputType>/i.test(project ?? '')
    const path = single ? shellWord(`./${projectFiles[0].name}`) : undefined
    return {
      stack: web ? 'aspnet' : 'dotnet',
      from: images.dotnet,
      install: path ? `dotnet restore ${path}` : undefined,
      start:
        executable && path
          ? (port: number) =>
              `${web ? `ASPNETCORE_URLS=http://127.0.0.1:${port} ` : ''}dotnet run --project ${path} --no-restore --no-launch-profile`
          : undefined,
      env: {
        HOME: '/data',
        DOTNET_CLI_HOME: '/data/.hermitbox/dotnet',
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      },
    }
  }
}
