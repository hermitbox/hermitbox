// SPDX-License-Identifier: Apache-2.0
/** Go, Ruby and PHP projects execute on their own pinned runtime images. */
import { loopbackPreview } from '../loopback-preview.ts'
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import watchedBuild from '../watched-build.sh' with { type: 'text' }
import aspnetSource from './aspnet/Program.cs' with { type: 'text' }
import dotnetSource from './dotnet/Program.cs' with { type: 'text' }
import javaDev from './java/dev.sh' with { type: 'text' }
import javaMain from './java/Main.java' with { type: 'text' }
import javaTest from './java/ProjectTest.java' with { type: 'text' }
import devGo from './go/dev.sh' with { type: 'text' }
import goMain from './go/main.go' with { type: 'text' }
import goTest from './go/main_test.go' with { type: 'text' }
import images from './images.json'
import phpMain from './php/index.php' with { type: 'text' }
import phpTest from './php/test.php' with { type: 'text' }
import rubyMessage from './ruby/message.rb' with { type: 'text' }
import rubyMain from './ruby/server.rb' with { type: 'text' }
import rubyTest from './ruby/test.rb' with { type: 'text' }

type RuntimeProject = {
  files: Record<string, string>
  env: Record<string, string>
  run: string[]
  ready: string
  start: string
  guide: string
}
function dotnetProject(web: boolean): RuntimeProject {
  const sdk = web ? 'Microsoft.NET.Sdk.Web' : 'Microsoft.NET.Sdk'
  const source = web ? aspnetSource : dotnetSource
  return {
    files: {
      'Program.cs': source,
      'Project.csproj': [
        `<Project Sdk="${sdk}">`,
        '  <PropertyGroup>',
        '    <TargetFramework>net10.0</TargetFramework>',
        '    <OutputType>Exe</OutputType>',
        '    <ImplicitUsings>enable</ImplicitUsings>',
        '    <Nullable>enable</Nullable>',
        '  </PropertyGroup>',
        '</Project>',
        '',
      ].join('\n'),
    },
    env: {
      // NuGet keeps its packages and migration lock under HOME, which is / for the workload user.
      HOME: '/data',
      DOTNET_CLI_HOME: '/data/.hermitbox/dotnet',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
      DOTNET_USE_POLLING_FILE_WATCHER: '1',
      DOTNET_WATCH_SUPPRESS_LAUNCH_BROWSER: '1',
      DOTNET_WATCH_RESTART_ON_RUDE_EDIT: '1',
    },
    run: ['dotnet restore -p:NuGetAudit=false', 'dotnet run --no-restore -- --test'],
    ready: 'dotnet build --no-restore --configuration Release',
    start: 'exec dotnet watch run --non-interactive --no-launch-profile',
    guide:
      'Edit `Program.cs` to change the HTTP response. Start the watched project with `dotnet watch run`, test with `dotnet run -- --test` and build with `dotnet build --configuration Release`.',
  }
}

const projects: Record<'go' | 'ruby' | 'php' | 'java' | 'dotnet' | 'aspnet', RuntimeProject> = {
  java: {
    files: {
      'Main.java': javaMain,
      'ProjectTest.java': javaTest,
      'dev.sh': javaDev,
      'scripts/watch-build.sh': watchedBuild,
    },
    env: {},
    run: [
      'mkdir -p .hermitbox/classes && javac -d .hermitbox/classes Main.java ProjectTest.java && java -cp .hermitbox/classes ProjectTest',
    ],
    ready: 'javac -d .hermitbox/classes Main.java',
    start: 'exec sh dev.sh',
    guide:
      'Edit `Main.java`. Start the watched server with `sh dev.sh`. Compile with `javac Main.java ProjectTest.java` and run `java ProjectTest` to test both HTTP routes.',
  },
  dotnet: dotnetProject(false),
  aspnet: dotnetProject(true),
  go: {
    files: {
      'go.mod': 'module example.local/project\n\ngo 1.27.4\n',
      'main.go': goMain,
      'main_test.go': goTest,
      'dev.sh': devGo,
      'scripts/watch-build.sh': watchedBuild,
    },
    env: { GOCACHE: '/data/.hermitbox/go-build', GOTOOLCHAIN: 'local', CGO_ENABLED: '0' },
    run: ['go test ./...'],
    ready: 'mkdir -p .hermitbox/bin && go build -o .hermitbox/bin/server .',
    start: 'exec sh dev.sh',
    guide:
      'Edit `main.go`. Start the development server with `sh dev.sh`; it rebuilds edited Go sources. Run `go test ./...` to test or `go build -o server .` to build.',
  },
  ruby: {
    files: { 'message.rb': rubyMessage, 'server.rb': rubyMain, 'test.rb': rubyTest },
    env: { GEM_HOME: '/data/.hermitbox/gems', GEM_PATH: '/data/.hermitbox/gems' },
    run: [
      [
        'set -eu',
        'pkg=$(mktemp -d)',
        'trap \'rm -rf "$pkg"\' EXIT',
        'cd "$pkg"',
        `ruby -ropen-uri -e 'URI(ARGV[0]).open { |source| File.open(ARGV[1], "wb") { |file| IO.copy_stream(source, file) } }' https://rubygems.org/gems/webrick-1.9.2.gem webrick-1.9.2.gem`,
        'echo "beb4a15fc474defed24a3bda4ffd88a490d517c9e4e6118c3edce59e45864131  webrick-1.9.2.gem" | sha256sum -c -',
        'gem install --local --no-document webrick-1.9.2.gem',
      ].join('\n'),
      'ruby test.rb',
    ],
    ready: 'ruby -c server.rb && ruby -rwebrick -e \'abort unless WEBrick::VERSION == "1.9.2"\'',
    start: 'exec ruby server.rb',
    guide:
      'Edit `message.rb` and refresh to see its response. Start with `ruby server.rb`, run `ruby test.rb` to test and `ruby -c server.rb` to check the server.',
  },
  php: {
    files: { 'public/index.php': phpMain, 'test.php': phpTest },
    env: {},
    run: ['php test.php'],
    ready: 'php -l public/index.php && php -l test.php',
    start: 'exec php -S "127.0.0.1:${PORT:-3000}" -t public',
    guide:
      'Edit `public/index.php` and refresh to see its response. Start with `php -S 127.0.0.1:3000 -t public`, run `php test.php` to test and `php -l public/index.php` to check the source.',
  },
}

export function nativeProject(name: string, image?: string) {
  if (
    name !== 'go' &&
    name !== 'ruby' &&
    name !== 'php' &&
    name !== 'java' &&
    name !== 'dotnet' &&
    name !== 'aspnet'
  )
    return
  const from = image ?? images[name === 'aspnet' ? 'dotnet' : name]
  if (!/@sha256:[a-f0-9]{64}$/.test(from)) throw new Error('Stack templates require a digest-pinned image')
  const { guide, files, env, run, ready, start } = projects[name]
  return {
    name,
    from,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env,
    files: {
      ...files,
      'AGENTS.md': `# ${name} project\n\n${guide}\n\nThe ready preview serves port 3000.\n`,
    },
    run,
    ready,
    start,
    preview: loopbackPreview(3000),
  } satisfies TemplateOptions
}
