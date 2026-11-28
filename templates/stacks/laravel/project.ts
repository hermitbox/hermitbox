// SPDX-License-Identifier: Apache-2.0
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import { loopbackPreview } from '../loopback-preview.ts'
import images from '../native/images.json'
import agents from './AGENTS.md' with { type: 'text' }
import controller from './app/Http/Controllers/GreetingController.php' with { type: 'text' }
import artisan from './artisan.php' with { type: 'text' }
import bootstrap from './bootstrap/app.php' with { type: 'text' }
import providers from './bootstrap/providers.php' with { type: 'text' }
import manifest from './composer.json'
import lock from './composer.lock' with { type: 'text' }
import installer from './install-composer.php' with { type: 'text' }
import index from './public/index.php' with { type: 'text' }
import routes from './routes/api.php' with { type: 'text' }
import tests from './tests/routes.php' with { type: 'text' }

export function laravelProject(image = images.php) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'laravel',
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: {
      APP_ENV: 'local',
      CACHE_STORE: 'array',
      SESSION_DRIVER: 'array',
      LOG_CHANNEL: 'stderr',
      COMPOSER_HOME: '/data/.hermitbox/composer',
      COMPOSER_CACHE_DIR: '/tmp/composer-cache',
    },
    files: {
      'AGENTS.md': agents,
      'composer.json': JSON.stringify(manifest),
      'composer.lock': lock,
      'install-composer.php': installer,
      artisan,
      'app/Http/Controllers/GreetingController.php': controller,
      'bootstrap/app.php': bootstrap,
      'bootstrap/providers.php': providers,
      'public/index.php': index,
      'routes/api.php': routes,
      'tests/routes.php': tests,
    },
    run: [
      'mkdir -p bootstrap/cache resources/views storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs',
      'php install-composer.php',
      'php .hermitbox/composer.phar --no-plugins install --no-interaction --prefer-dist --no-progress',
      'php .hermitbox/composer.phar --no-plugins test',
    ],
    ready: [
      'set -eu',
      `trap 'php artisan optimize:clear >/dev/null' EXIT`,
      'APP_ENV=production php artisan optimize',
      'APP_ENV=production php tests/routes.php',
    ].join('\n'),
    start: 'exec php artisan serve --host=127.0.0.1 --port="${PORT:-3000}" --tries=1',
    preview: loopbackPreview(3000),
  } satisfies TemplateOptions
}
