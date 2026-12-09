// SPDX-License-Identifier: AGPL-3.0-only
/** Private image files and embedded services. Credentials are persisted once, and one added since
 * (the sandbox secrets key) is added once; regenerable node configuration uses atomic replacement. Contents stay out of ordinary subprocess diagnostics. */
import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { generateArchiveKey } from '../control/src/archive-keys.ts'
import { HOST_MACHINE } from '../control/src/bundle-release.ts'
import { FleetCa } from '../control/src/ca.ts'
import { SECOND_MS } from '../control/src/durations.ts'
import { ensureEmbeddedDatabase } from '../control/src/embedded-postgres.ts'
import { newSecretKey } from '../control/src/sealed-secrets.ts'
import { ensureBucket } from '../control/src/store-bootstrap.ts'
import {
  bundleBinary,
  embeddedUser,
  postgresBinary,
  privateDirectory,
} from './local-layout.ts'

import { createPrivateFile } from './private-file.ts'

export { createPrivateFile } from './private-file.ts'

export const IMAGE_NODE_CONFIG = 'hermitboxd.toml'
/** The `[capacity]` section of the node configuration each start writes again: the reserves it
 * measured, where the tier has them, and the free-disk floor a person set in the file it replaces,
 * which `hermitbox doctor` tells them to lower, so the next start doesn't undo it. */
export function capacitySection(
  previous: string | undefined,
  reserved?: { memoryMb: number; cpuMillis: number },
) {
  let floor: unknown
  try {
    floor = (
      Bun.TOML.parse(previous ?? '') as {
        capacity?: { min_free_disk_mb?: unknown }
      }
    ).capacity?.min_free_disk_mb
  } catch {}
  const lines = [
    ...(reserved
      ? [
          `reserved_memory_mb = ${reserved.memoryMb}`,
          `reserved_cpu_millis = ${reserved.cpuMillis}`,
        ]
      : []),
    ...(Number.isSafeInteger(floor) && (floor as number) >= 0
      ? [`min_free_disk_mb = ${floor}`]
      : []),
  ]
  return lines.length ? ['[capacity]', ...lines].join('\n') : ''
}
// Tini 0.19.0's -p option accepts a signal name, as its --help documents.
export const PARENT_DEATH_SIGNAL = 'SIGTERM' satisfies NodeJS.Signals
function serviceIds() {
  return embeddedUser()
}
const secret = () => randomBytes(32).toString('hex')
/** The startup failures whose messages the image writes itself, naming only paths, IDs and the
 * setting to change, so its log may show them. */
export const HOST_PROBLEMS = ['UNSAFE_STATE', 'INVALID_PUBLIC_URL']
/** The address callers reach the image at: `HERMITBOX_PUBLIC_URL`, else the one the platform
 * names, else loopback. A variable set but empty, as a platform's form leaves one, is unset. */
export function publicOrigin(env: NodeJS.ProcessEnv, port: number) {
  const set = (name: string) => env[name]?.trim() || undefined
  const origin =
    set('HERMITBOX_PUBLIC_URL') ??
    set('RENDER_EXTERNAL_URL') ??
    (set('RAILWAY_PUBLIC_DOMAIN')
      ? `https://${set('RAILWAY_PUBLIC_DOMAIN')}`
      : undefined) ??
    (set('FLY_APP_NAME')
      ? `https://${set('FLY_APP_NAME')}.fly.dev`
      : undefined) ??
    (set('KOYEB_PUBLIC_DOMAIN')
      ? `https://${set('KOYEB_PUBLIC_DOMAIN')}`
      : undefined) ??
    `http://127.0.0.1:${port}`
  const parsed = URL.parse(origin)
  if (
    !parsed ||
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  )
    throw Object.assign(
      new Error(
        `HERMITBOX_PUBLIC_URL must be an HTTP origin such as https://sandboxes.example.com, with no path, query or credentials`,
      ),
      { code: 'INVALID_PUBLIC_URL' },
    )
  return origin
}
export async function credentials(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o711 })
  const rootInfo = lstatSync(root)
  if (!rootInfo.isDirectory())
    throw Object.assign(
      new Error(`Unsafe state directory: ${root} is not a directory`),
      { code: 'UNSAFE_STATE' },
    )
  if (rootInfo.uid !== process.getuid?.())
    throw Object.assign(
      new Error(
        `Unsafe state directory: ${root} belongs to uid ${rootInfo.uid}, and this runs as uid ${process.getuid?.()}. Run the image as uid ${rootInfo.uid} (docker run --user ${rootInfo.uid}), or give the volume to uid ${process.getuid?.()} (chown -R ${process.getuid?.()} on it)`,
      ),
      { code: 'UNSAFE_STATE' },
    )
  chmodSync(
    root,
    process.env.HERMITBOX_LOCAL_PRESET && process.getuid?.() !== 0
      ? 0o700
      : 0o711,
  )
  const privateDir = privateDirectory(root)
  mkdirSync(privateDir, { recursive: true, mode: 0o700 })
  const privateInfo = lstatSync(privateDir)
  if (
    !privateInfo.isDirectory() ||
    privateInfo.uid !== process.getuid?.() ||
    privateInfo.mode & 0o077
  )
    throw Object.assign(new Error('Unsafe private directory'), {
      code: 'UNSAFE_PRIVATE',
    })
  const path = join(privateDir, 'credentials.json')
  if (!existsSync(path)) {
    const ca = await FleetCa.generate('hermitbox')
    createPrivateFile(
      path,
      JSON.stringify({
        caCert: ca.certPem,
        caKey: ca.keyPem,
        operator: secret(),
        providerSealKey: secret(),
        edge: secret(),
        key: `hermitbox_${randomBytes(32).toString('base64url')}`,
        password: secret(),
        access: randomBytes(10).toString('hex'),
        storeSecret: secret(),
        secrets: newSecretKey(),
        archiveKeys: await generateArchiveKey(),
      }),
    )
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  let encoded: string
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw Object.assign(new Error('Unsafe credential file'), {
        code: 'UNSAFE_CREDENTIALS',
      })
    encoded = readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
  const values = JSON.parse(encoded) as {
    caCert: string
    caKey: string
    operator: string
    providerSealKey?: string
    edge: string
    key: string
    password: string
    access: string
    storeSecret: string
    secrets?: string
    archiveKeys?: string
  }
  const secrets = values.secrets ?? newSecretKey()
  const archiveKeys = values.archiveKeys ?? (await generateArchiveKey())
  if (values.secrets && values.archiveKeys) {
    return { ...values, secrets, archiveKeys }
  }
  createPrivateFile(
    path,
    JSON.stringify({ ...values, secrets, archiveKeys }),
    true,
  )
  return { ...values, secrets, archiveKeys }
}
export async function until(
  label: string,
  work: () => Promise<boolean>,
  seconds = 30,
) {
  const deadline = Date.now() + seconds * SECOND_MS
  do {
    if (await work().catch(() => false)) return
    await Bun.sleep(SECOND_MS / 100)
  } while (Date.now() < deadline)
  throw new Error(`${label} did not become ready`)
}
export function supervisedCommand(args: string[]) {
  return process.env.HERMITBOX_LOCAL_PRESET
    ? [
        bundleBinary('tini', 'tini'),
        '-s',
        '-g',
        '-p',
        PARENT_DEATH_SIGNAL,
        '--',
        ...args,
      ]
    : args
}
export function serviceCommand(args: string[]) {
  const command =
    process.getuid?.() === 0
      ? [
          bundleBinary('setpriv', 'setpriv'),
          `--reuid=${serviceIds().uid}`,
          `--regid=${serviceIds().gid}`,
          '--clear-groups',
          ...args,
        ]
      : args
  return supervisedCommand(command)
}

export function privateLog(root: string, name: string) {
  const fd = openSync(
    join(privateDirectory(root), `${name}.log`),
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  )
  const info = fstatSync(fd)
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    closeSync(fd)
    throw Object.assign(new Error('Unsafe private log'), { code: 'UNSAFE_LOG' })
  }
  return fd
}
export async function embedded(
  root: string,
  values: Awaited<ReturnType<typeof credentials>>,
  children: Bun.Subprocess[],
  options = { runtime: root, storePort: 9000, local: false },
) {
  let database = process.env.DATABASE_URL
  if (!database) {
    const directory = join(root, 'postgres')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (process.getuid?.() === 0)
      chownSync(directory, serviceIds().uid, serviceIds().gid)
    const data = join(directory, 'data')
    const socket = options.local ? join(options.runtime, 'postgres') : directory
    mkdirSync(socket, { recursive: true, mode: 0o700 })
    if (process.getuid?.() === 0)
      chownSync(socket, serviceIds().uid, serviceIds().gid)
    const environment = { ...process.env }
    if (process.getuid?.() !== 0 || options.local) {
      const ids =
        process.getuid?.() === 0
          ? serviceIds()
          : { uid: process.getuid?.(), gid: process.getgid?.() }
      const passwd = join(
          options.local ? directory : privateDirectory(root),
          'passwd',
        ),
        group = join(
          options.local ? directory : privateDirectory(root),
          'group',
        )
      writeFileSync(
        passwd,
        `hermitbox:x:${ids.uid}:${ids.gid}:hermitbox:${directory}:/bin/sh\n`,
        {
          mode: 0o600,
        },
      )
      writeFileSync(group, `hermitbox:x:${ids.gid}:\n`, { mode: 0o600 })
      if (process.getuid?.() === 0) {
        chownSync(passwd, serviceIds().uid, serviceIds().gid)
        chownSync(group, serviceIds().uid, serviceIds().gid)
      }
      Object.assign(environment, {
        ...(!process.env.HERMITBOX_BUNDLE_DIR
          ? {
              LD_PRELOAD: `/usr/lib/${HOST_MACHINE}-linux-gnu/libnss_wrapper.so`,
            }
          : {}),
        NSS_WRAPPER_PASSWD: passwd,
        NSS_WRAPPER_GROUP: group,
      })
    }
    const log = privateLog(root, 'postgres')
    if (!existsSync(join(data, 'PG_VERSION'))) {
      const initialized = options.local
        ? join(directory, `data-next-${randomUUID()}`)
        : data
      const password = join(directory, 'password')
      writeFileSync(password, values.password, { mode: 0o600 })
      if (process.getuid?.() === 0)
        chownSync(password, serviceIds().uid, serviceIds().gid)
      const init = Bun.spawn(
        serviceCommand([
          postgresBinary('initdb'),
          '-D',
          initialized,
          '-U',
          'hermitbox',
          '--auth=scram-sha-256',
          `--pwfile=${password}`,
          '--no-instructions',
          ...(options.local ? ['--locale=C', '--encoding=UTF8'] : []),
        ]),
        { env: environment, stdout: log, stderr: log },
      )
      if (await init.exited)
        throw new Error('Embedded Postgres initialization failed')
      if (options.local) renameSync(initialized, data)
    }
    const postgres = Bun.spawn(
      serviceCommand([
        postgresBinary('postgres'),
        '-D',
        data,
        '-h',
        options.local ? '' : '127.0.0.1',
        '-p',
        '5432',
        '-k',
        socket,
      ]),
      { env: environment, stdout: log, stderr: log },
    )
    children.push(postgres)
    await until(
      'Embedded Postgres',
      async () =>
        Bun.spawnSync(
          [
            postgresBinary('pg_isready'),
            '-h',
            options.local ? socket : '127.0.0.1',
            '-p',
            '5432',
            '-U',
            'hermitbox',
            '-d',
            'postgres',
          ],
          { stdout: 'ignore', stderr: 'ignore' },
        ).exitCode === 0,
    )
    await ensureEmbeddedDatabase(
      options.local ? socket : '127.0.0.1',
      values.password,
    )
    database = options.local
      ? `postgres://hermitbox:${values.password}@localhost/hermitbox?host=${encodeURIComponent(socket)}`
      : `postgres://hermitbox:${values.password}@127.0.0.1:5432/hermitbox`
  }
  const external = Boolean(process.env.S3_ENDPOINT)
  const s3 = {
    endpoint:
      process.env.S3_ENDPOINT ?? `http://127.0.0.1:${options.storePort}`,
    bucket: process.env.S3_BUCKET ?? 'hermitbox-snapshots',
    accessKeyId: process.env.S3_ACCESS_KEY ?? values.access,
    secretAccessKey: process.env.S3_SECRET_KEY ?? values.storeSecret,
  }
  if (!external) {
    const directory = join(root, 'objects')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (process.getuid?.() === 0)
      chownSync(directory, serviceIds().uid, serviceIds().gid)
    const log = privateLog(root, 'store')
    children.push(
      Bun.spawn(
        serviceCommand([
          bundleBinary('rustfs', '/usr/local/bin/rustfs'),
          directory,
        ]),
        {
          env: {
            ...process.env,
            RUSTFS_ADDRESS: `127.0.0.1:${options.storePort}`,
            RUSTFS_CONSOLE_ENABLE: 'false',
            RUSTFS_ACCESS_KEY: s3.accessKeyId,
            RUSTFS_SECRET_KEY: s3.secretAccessKey,
          },
          stdout: log,
          stderr: log,
        },
      ),
    )
  }
  await until('Object store', async () => {
    await ensureBucket(s3)
    return true
  })
  return { database, s3 }
}
