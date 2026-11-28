// SPDX-License-Identifier: Apache-2.0
import { loopbackPreview } from '../loopback-preview.ts'
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import images from '../native/images.json'
import watchedBuild from '../watched-build.sh' with { type: 'text' }
import axumLock from './axum/Cargo.lock' with { type: 'text' }
import axumManifest from './axum/Cargo.toml' with { type: 'text' }
import axumMain from './axum/main.rs' with { type: 'text' }
import dev from './dev.sh' with { type: 'text' }
import rustLock from './standalone/Cargo.lock' with { type: 'text' }
import rustManifest from './standalone/Cargo.toml' with { type: 'text' }
import rustMain from './standalone/main.rs' with { type: 'text' }

const projects = {
  rust: { manifest: rustManifest, lock: rustLock, main: rustMain, title: 'Rust HTTP service' },
  axum: { manifest: axumManifest, lock: axumLock, main: axumMain, title: 'Axum API' },
}

export function rustProject(name: string, image = images.rust) {
  if (name !== 'rust' && name !== 'axum') return
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  const { manifest, lock, main, title } = projects[name]
  return {
    name,
    from: image,
    isolation: 'container',
    units: undefined,
    workdir: '/data',
    env: {
      PATH: '/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      RUSTUP_HOME: '/usr/local/rustup',
      CARGO_HOME: '/data/.hermitbox/cargo',
      CARGO_INCREMENTAL: '0',
      CARGO_PROFILE_DEV_DEBUG: '0',
    },
    files: {
      'Cargo.toml': manifest,
      'Cargo.lock': lock,
      'src/main.rs': main,
      'dev.sh': dev,
      'scripts/watch-build.sh': watchedBuild,
      'AGENTS.md': `# ${title}\n\nEdit \`src/main.rs\` to change the JSON route. Run \`sh dev.sh\` to rebuild changes and serve port 3000. Set \`PORT\` to select another port.\n\nRun \`cargo test --locked\` to test and \`cargo build --locked --release\` to build the production binary, then run \`target/release/server\`.\n`,
    },
    run: ['cargo test --locked'],
    ready: 'cargo build --locked',
    start: 'exec sh dev.sh',
    preview: loopbackPreview(3000),
  } satisfies TemplateOptions
}
