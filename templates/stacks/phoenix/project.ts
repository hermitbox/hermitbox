// SPDX-License-Identifier: Apache-2.0
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import { loopbackPreview } from '../loopback-preview.ts'
import images from '../native/images.json'
import agents from './AGENTS.md' with { type: 'text' }
import config from './config/config.exs' with { type: 'text' }
import runtimeConfig from './config/runtime.exs' with { type: 'text' }
import application from './lib/hermitbox/application.ex' with { type: 'text' }
import endpoint from './lib/hermitbox_web/endpoint.ex' with { type: 'text' }
import errorJSON from './lib/hermitbox_web/error_json.ex' with { type: 'text' }
import controller from './lib/hermitbox_web/greeting_controller.ex' with { type: 'text' }
import router from './lib/hermitbox_web/router.ex' with { type: 'text' }
import manifest from './mix.exs' with { type: 'text' }
import lock from './mix.lock' with { type: 'text' }
import releaseEnv from './release-env.sh' with { type: 'text' }
import tests from './test/greeting_test.exs' with { type: 'text' }
import helper from './test/test_helper.exs' with { type: 'text' }

export function phoenixProject(image = images.elixir) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'phoenix',
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: {
      MIX_HOME: '/data/.hermitbox/mix',
      HEX_HOME: '/data/.hermitbox/hex',
      ERL_FLAGS: '+S 2:2 +SDcpu 1 +SDio 1',
    },
    files: {
      'AGENTS.md': agents,
      'mix.exs': manifest,
      'mix.lock': lock,
      'config/config.exs': config,
      'config/runtime.exs': runtimeConfig,
      'lib/hermitbox/application.ex': application,
      'lib/hermitbox_web/endpoint.ex': endpoint,
      'lib/hermitbox_web/error_json.ex': errorJSON,
      'lib/hermitbox_web/greeting_controller.ex': controller,
      'lib/hermitbox_web/router.ex': router,
      'rel/env.sh.eex': releaseEnv,
      'test/greeting_test.exs': tests,
      'test/test_helper.exs': helper,
    },
    run: [
      'mix archive.install https://builds.hex.pm/installs/1.20.0/hex-2.7.0-otp-29.ez --sha512 d6631b4954a967d5c92d730c181de71eceeca703401588d5292e95c66ea5acc0fefcf90d90133d1f034b58dea485dcbdcfc3a449bf75e5b9f0c6e60c9f777ab0 --force',
      'mix local.rebar rebar3 https://builds.hex.pm/installs/1.18.4/rebar3-3.28.0-otp-29 --sha512 b51946058fbe4aa823185bfe27204be59be439982ac3a3e1dbd9f8260b9af046fcfdfbd9066283c3fbba5a2a45dc3570550c12a9a548daf223b80cac222a6d0f --force',
      'mix deps.get --check-locked',
      'mix test',
      'mix compile',
    ],
    ready: 'MIX_ENV=prod mix release --overwrite',
    start: 'exec mix phx.server',
    preview: loopbackPreview(3000),
  } satisfies TemplateOptions
}
