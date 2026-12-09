// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Systemd templates for private control/storage and public byte fronts. No template contains a secret.
 * hermitboxd's own units are hermitboxd's: the installed one writes them (`nodeUnits`). */

import { MANAGED_API_RUNTIME } from '../../control/src/managed-api.ts'
// The Dockerfile owns the RustFS pin the image build copies its binary from; the unit starts the same index.
import dockerfile from '../../Dockerfile' with { type: 'text' }

const rustfs =
  /^FROM (ghcr\.io\/rustfs\/rustfs:[\w.-]+@sha256:[a-f0-9]{64}) AS object-store$/m.exec(
    dockerfile,
  )?.[1]
/** The storage images, each by its multi-architecture index digest, so a moved tag or a wrong
 * cached image never reaches the storage volume or the unit's credentials. PostgreSQL's is the
 * 17.12 index the mirror and Docker Hub serve for the tag (`docker buildx imagetools inspect`),
 * with linux/amd64 sha256:e80acae3… and linux/arm64 sha256:e5f8ac60…. Each name lists where the
 * image may come from, in order: Google's mirror of Docker Hub, then Docker Hub itself, so the
 * mirror's per-minute quota doesn't stop an install. */
const POSTGRES_INDEX =
  'postgres:17.12-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73'
export const STORAGE_IMAGES = {
  postgres: [
    `mirror.gcr.io/library/${POSTGRES_INDEX}`,
    `docker.io/library/${POSTGRES_INDEX}`,
  ],
  store: rustfs ? [rustfs] : [],
} as const satisfies Record<'postgres' | 'store', readonly string[]>
export function service(name: 'control' | 'edge', managedApiTls = false) {
  return `[Unit]
Description=hermitbox ${name}
After=network-online.target hermitbox-postgres.service hermitbox-store.service
Wants=network-online.target
[Service]
User=hermitbox
Group=hermitbox
EnvironmentFile=/etc/hermitbox/${name}.env
ExecStart=/opt/hermitbox/hermitbox-${name}
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
${name === 'edge' ? 'AmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE' : ''}
${name === 'edge' && managedApiTls ? `RuntimeDirectory=${MANAGED_API_RUNTIME}\nRuntimeDirectoryMode=0750\nUMask=0077` : ''}
[Install]
WantedBy=multi-user.target
`
}
/** The unit that runs a storage container from `image`, one of `STORAGE_IMAGES[name]`: the one
 * Docker holds (`localStorageImage`). */
export function container(
  name: 'postgres' | 'store',
  docker: string,
  image: string | undefined = STORAGE_IMAGES[name][0],
) {
  const postgres = name === 'postgres'
  if (!image) throw new Error('The Dockerfile pins no RustFS index digest')
  const port = postgres ? '5432' : '9000',
    volume = postgres ? '/var/lib/postgresql/data' : '/data'
  const command = postgres
    ? 'exec /usr/local/bin/docker-entrypoint.sh postgres'
    : 'exec /usr/bin/rustfs /data'
  return `[Unit]
Description=hermitbox ${name} storage
After=docker.service
Requires=docker.service
[Service]
EnvironmentFile=/etc/hermitbox/${name}.env
ExecStart=${docker} run --rm --name hermitbox-${name} --label hermitbox.service=${name} --user root -p 127.0.0.1:${port}:${port} --mount type=volume,source=hermitbox-${name},target=${volume} --mount type=bind,source=/etc/hermitbox/${name}.env,target=/run/hermitbox.env,readonly --entrypoint /bin/sh ${image} -c "set -a; . /run/hermitbox.env; set +a; ${command}"
ExecStop=${docker} stop hermitbox-${name}
Restart=always
RestartSec=2
TimeoutStartSec=0
[Install]
WantedBy=multi-user.target
`
}
/** hermitboxd's own units as the installed hermitboxd ships them, written by it as `hermitboxd join` writes them
 * (src/cli/join.rs). On a server already enrolled join doesn't run again, so a release's unit
 * reaches it only this way. Whether any changed: systemd is reloaded before hermitboxd restarts. */
export function nodeUnits(hermitboxd: string, root?: string) {
  const asked = Bun.spawnSync(
    [hermitboxd, 'install-units', ...(root ? ['--root', root] : [])],
    {
      stderr: 'pipe',
    },
  )
  if (asked.exitCode !== 0)
    throw new Error(`hermitboxd could not write its units: ${asked.stderr}`)
  return asked.stdout.toString().trim() !== ''
}
