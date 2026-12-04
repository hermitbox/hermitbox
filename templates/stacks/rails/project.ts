// SPDX-License-Identifier: Apache-2.0
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import { loopbackPreview } from '../loopback-preview.ts'
import images from '../native/images.json'
import agents from './AGENTS.md' with { type: 'text' }
import gemfile from './Gemfile' with { type: 'text' }
import lock from './Gemfile.lock' with { type: 'text' }
import tasks from './Rakefile' with { type: 'text' }
import controller from './app/controllers/greetings_controller.rb' with { type: 'text' }
import cli from './bin/rails.rb' with { type: 'text' }
import rack from './config.ru' with { type: 'text' }
import application from './config/application.rb' with { type: 'text' }
import boot from './config/boot.rb' with { type: 'text' }
import environment from './config/environment.rb' with { type: 'text' }
import routes from './config/routes.rb' with { type: 'text' }
import test from './test/controller_test.rb' with { type: 'text' }

export function railsProject(image = images.rails) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'rails',
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: {
      PATH: '/data/.hermitbox/gems/bin:/usr/local/bundle/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      GEM_HOME: '/data/.hermitbox/gems',
      GEM_PATH: '/data/.hermitbox/gems:/usr/local/lib/ruby/gems/4.0.0',
      BUNDLE_APP_CONFIG: '/data/.hermitbox/bundle-config',
      BUNDLE_FROZEN: 'true',
      BUNDLE_PATH__SYSTEM: 'true',
    },
    files: {
      'AGENTS.md': agents,
      Gemfile: gemfile,
      'Gemfile.lock': lock,
      Rakefile: tasks,
      'bin/rails': cli,
      'config.ru': rack,
      'config/application.rb': application,
      'config/boot.rb': boot,
      'config/environment.rb': environment,
      'config/routes.rb': routes,
      'app/controllers/greetings_controller.rb': controller,
      'test/controller_test.rb': test,
    },
    run: ['bundle install --prefer-local', 'bundle exec ruby test/controller_test.rb'],
    ready: `RAILS_ENV=production SECRET_KEY_BASE="$(ruby -rsecurerandom -e 'print SecureRandom.hex(64)')" bundle exec ruby bin/rails zeitwerk:check`,
    start: 'exec bundle exec rackup -s webrick -o 127.0.0.1 -p "${PORT:-3000}"',
    preview: loopbackPreview(3000),
  } satisfies TemplateOptions
}
