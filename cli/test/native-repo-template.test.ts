// SPDX-License-Identifier: AGPL-3.0-only
/** Repository imports infer native projects from their committed entry points. */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import images from '../../templates/stacks/native/images.json'
import { inferRepository } from '../src/repo-inference.ts'

async function project(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'hermitbox-runtime-project-'))
  for (const [name, value] of Object.entries(files)) {
    const path = join(dir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, value)
  }
  return dir
}

test('a Go service imports its module and starts the root command', async () => {
  const dir = await project({
    'go.mod': 'module example.local/demo\ngo 1.27.4\n',
    'main.go': 'package main',
  })
  try {
    const plan = await inferRepository(dir)
    expect(plan).toMatchObject({ stack: 'go', from: images.go })
    expect(plan.install).toContain('go mod download')
    expect(plan.start).toContain('go run .')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plain PHP serves only a public document root and respects explicit port', async () => {
  const dir = await project({
    'public/index.php': '<?php echo "ready";',
    '.env': 'fixture',
  })
  try {
    const plan = await inferRepository(dir, { port: 8123 })
    expect(plan).toMatchObject({ stack: 'php', from: images.php, port: 8123 })
    expect(plan.start).toBe('php -S 127.0.0.1:8123 -t public')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a Rack project uses Bundler, while the caller can replace the start command', async () => {
  const dir = await project({
    Gemfile: 'gem "rackup"',
    'config.ru': 'run App.new',
  })
  try {
    const plan = await inferRepository(dir)
    expect(plan).toMatchObject({
      stack: 'ruby',
      from: images.ruby,
      install: 'bundle install',
    })
    expect(plan.start).toContain('bundle exec rackup')
    expect(
      (await inferRepository(dir, { start: 'ruby server.rb' })).start,
    ).toBe('ruby server.rb')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a Cargo binary respects its committed lockfile and selects the Rust image', async () => {
  const dir = await project({
    'Cargo.toml': '[package]\nname="server"\nversion="0.1.0"\n',
    'Cargo.lock': 'version = 4',
    'src/main.rs': 'fn main() {}',
  })
  try {
    const plan = await inferRepository(dir)
    expect(plan).toMatchObject({
      stack: 'rust',
      from: images.rust,
      install: 'cargo build --locked',
      start: 'cargo run --locked',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Rack apps use their declared HTTP server and ask when the executable is unknown', async () => {
  const dir = await project({
    Gemfile: 'gem "rack", "3.2.4"\ngem "puma", "7.1.0"\n',
    'config.ru': 'run App.new',
  })
  try {
    expect((await inferRepository(dir, { port: 8080 })).start).toBe(
      'bundle exec puma -b tcp://127.0.0.1:8080 config.ru',
    )
    await writeFile(join(dir, 'Gemfile'), 'gem "rack", "3.2.4"\n')
    await expect(inferRepository(dir)).rejects.toThrow('Set --start')
    await writeFile(
      join(dir, 'Gemfile.lock'),
      'GEM\n  specs:\n    rackup (2.2.0)\n',
    )
    expect((await inferRepository(dir)).start).toContain('bundle exec rackup')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Spring Boot Maven imports use the project wrapper with the inferred HTTP port', async () => {
  const dir = await project({
    mvnw: '#!/bin/sh',
    'pom.xml':
      '<project><build><plugins><plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
    'src/main/java/example/Application.java':
      'class Application { public static void main(String[] args) { SpringApplication.run(Application.class, args); } }',
  })
  try {
    expect(await inferRepository(dir, { port: 8081 })).toMatchObject({
      stack: 'spring-boot',
      from: images.java,
      install: 'sh ./mvnw -DskipTests package',
      start:
        'sh ./mvnw spring-boot:run -Dspring-boot.run.arguments=--server.port=8081',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a single ASP.NET project starts on the requested loopback URL', async () => {
  const dir = await project({
    'Preview.csproj':
      '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
  })
  try {
    const plan = await inferRepository(dir, { port: 8082 })
    expect(plan).toMatchObject({
      stack: 'aspnet',
      from: images.dotnet,
      port: 8082,
    })
    expect(plan.install).toContain('dotnet restore')
    expect(plan.start).toContain('ASPNETCORE_URLS=http://127.0.0.1:8082')
    await writeFile(join(dir, 'Another.csproj'), '<Project/>')
    await expect(inferRepository(dir)).rejects.toThrow('Set --start')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a class library and a Maven test dependency both need an explicit runnable entrypoint', async () => {
  const java = await project({
    mvnw: '#!/bin/sh',
    'pom.xml':
      '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-test</artifactId><scope>test</scope></dependency></dependencies></project>',
  })
  const dotnet = await project({
    'Sample.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
    'Class1.cs': 'public class Class1 {}',
  })
  try {
    for (const root of [java, dotnet])
      await expect(inferRepository(root)).rejects.toThrow('Set --start')
  } finally {
    await Promise.all(
      [java, dotnet].map((root) => rm(root, { recursive: true, force: true })),
    )
  }
})

test('an executable .NET project beside a solution names its selected project in both commands', async () => {
  const dir = await project({
    'My app.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
    'Demo.sln': '',
  })
  try {
    const plan = await inferRepository(dir)
    expect(plan.install).toBe("dotnet restore './My app.csproj'")
    expect(plan.start).toContain("--project './My app.csproj'")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
