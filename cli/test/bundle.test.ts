// SPDX-License-Identifier: AGPL-3.0-only
/** Real archive and signature failures must precede extraction or activation. These tests
 * do not substitute for the fresh-user and booted-distribution installer acceptance. */
import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bundleStatement,
  HOST_BUNDLE,
  HOST_MACHINE,
  releaseAsset,
  releasedFor,
} from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { RELEASE_SIGNATURE_BYTES } from '../../control/src/release-signature.ts'
import { bundleFiles, hashFile } from '../src/bundle-download.ts'
import { stageBundle } from '../src/bundle-install.ts'
import { verifyBundleSignature } from '../src/bundle-trust.ts'
import { userPaths } from '../src/up-paths.ts'
import { presetFlagProblem, selectPreset } from '../src/up-preset.ts'

async function fixture(architecture = HOST_MACHINE) {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-bundle-'))
  const home = join(directory, 'home'),
    source = join(directory, 'release')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(source)
  const keys = generateKeyPairSync('ml-dsa-65')
  const trustedKeys = keys.publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString()
  const archive = join(source, HOST_BUNDLE)
  const resign = async () => {
    const digest = await hashFile(archive)
    writeFileSync(join(source, 'SHA256SUMS'), `${digest}  ${HOST_BUNDLE}\n`)
    writeFileSync(
      join(source, `${HOST_BUNDLE}.sig`),
      sign(
        null,
        Buffer.from(bundleStatement(HERMITBOX_VERSION, digest)),
        keys.privateKey,
      ),
    )
    return digest
  }
  await Bun.Archive.write(
    archive,
    {
      'bundle.json': JSON.stringify({
        version: HERMITBOX_VERSION,
        architecture,
        serviceUid: 1001,
        serviceGid: 1001,
        postgres: { major: '17', version: '17.12.0' },
      }),
      'bin/sentinel': 'must never execute during verification',
      'bin/vm-bundle.json': '{}',
    },
    { compress: 'gzip' },
  )
  const digest = await resign()
  return {
    directory,
    source,
    archive,
    trustedKeys,
    resign,
    digest,
    paths: userPaths({}, home),
    close: () => rmSync(directory, { recursive: true, force: true }),
  }
}

test('a real signed archive stages without activating or writing state', async () => {
  const f = await fixture()
  try {
    const staged = await stageBundle(f.paths, {
      source: f.source,
      trustedKeys: f.trustedKeys,
    })
    expect(staged.digest).toBe(f.digest)
    expect(existsSync(join(staged.unpacked, 'bin/sentinel'))).toBe(true)
    expect(existsSync(f.paths.config)).toBe(false)
    expect(existsSync(f.paths.state)).toBe(false)
    expect(existsSync(f.paths.data)).toBe(false)
    rmSync(staged.temporary, { recursive: true })
  } finally {
    f.close()
  }
})

test("a signed bundle built for another machine is refused, and each machine's files are named", async () => {
  const f = await fixture(HOST_MACHINE === 'aarch64' ? 'x86_64' : 'aarch64')
  try {
    await expect(
      stageBundle(f.paths, { source: f.source, trustedKeys: f.trustedKeys }),
    ).rejects.toThrow('Host bundle metadata does not match this release')
  } finally {
    f.close()
  }
  expect(HOST_BUNDLE).toBe(`hermitbox-bundle-linux-${process.arch}.tar.gz`)
  expect(releaseAsset('hermitboxd', 'x64')).toBe('hermitboxd')
  expect(releaseAsset('hermitboxd.bootstrap.sig', 'x64')).toBe(
    'hermitboxd.bootstrap.sig',
  )
  expect(releaseAsset('hermitboxd', 'arm64')).toBe('hermitboxd-linux-arm64')
  expect(releaseAsset('hermitboxd.bootstrap.sig', 'arm64')).toBe(
    'hermitboxd-linux-arm64.bootstrap.sig',
  )
  expect(releaseAsset('hermitbox-control-assets.tar.gz', 'arm64')).toBe(
    'hermitbox-control-assets-linux-arm64.tar.gz',
  )
  expect(['x86_64', 'aarch64', 'riscv64'].map(releasedFor)).toEqual([
    true,
    true,
    false,
  ])
})

test('signed VM pins keep their readonly mode under a private installer umask', async () => {
  const f = await fixture()
  try {
    const script = `
      import {statSync,rmSync} from 'node:fs';
      import {join} from 'node:path';
      const {stageBundle}=await import(process.argv[1]);
      process.umask(0o077);
      const {paths,source,trustedKeys}=JSON.parse(process.argv[2]);
      const staged=await stageBundle(paths,{source,trustedKeys});
      console.log(statSync(join(staged.unpacked,'bin/vm-bundle.json')).mode & 0o777);
      rmSync(staged.temporary,{recursive:true});
    `
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        script,
        join(import.meta.dir, '../src/bundle-install.ts'),
        JSON.stringify({
          paths: f.paths,
          source: f.source,
          trustedKeys: f.trustedKeys,
        }),
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [status, output, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    // Only the steps' progress lines: no warning or error.
    expect(error).toBe(
      'Checking the host bundle\nVerifying the release signature\nUnpacking the host bundle\n',
    )
    expect(status).toBe(0)
    expect(Number(output.trim())).toBe(0o444)
  } finally {
    f.close()
  }
})

test('matching attacker checksums cannot authenticate a changed archive', async () => {
  const f = await fixture()
  try {
    await Bun.Archive.write(
      f.archive,
      { sentinel: 'changed' },
      { compress: 'gzip' },
    )
    const digest = await hashFile(f.archive)
    writeFileSync(join(f.source, 'SHA256SUMS'), `${digest}  ${HOST_BUNDLE}\n`)
    await expect(
      stageBundle(f.paths, { source: f.source, trustedKeys: f.trustedKeys }),
    ).rejects.toThrow('trusted release key')
    expect(readdirSync(f.paths.cache)).toEqual([])
    expect(existsSync(f.paths.data)).toBe(false)
    const signature = sign(
      null,
      Buffer.from(bundleStatement('999.0.0', digest)),
      generateKeyPairSync('ml-dsa-65').privateKey,
    )
    expect(() =>
      verifyBundleSignature(
        HERMITBOX_VERSION,
        digest,
        signature,
        f.trustedKeys,
      ),
    ).toThrow('trusted release key')
  } finally {
    f.close()
  }
})

test('a release key or signature of any algorithm but ML-DSA-65 is refused', async () => {
  const f = await fixture()
  try {
    const digest = await hashFile(f.archive)
    const statement = Buffer.from(bundleStatement(HERMITBOX_VERSION, digest))
    const ed25519 = generateKeyPairSync('ed25519')
    const trusted = ed25519.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString()
    const signature = sign(null, statement, ed25519.privateKey)
    expect(() =>
      verifyBundleSignature(HERMITBOX_VERSION, digest, signature, trusted),
    ).toThrow('signature must be ml-dsa-65')
    expect(() =>
      verifyBundleSignature(
        HERMITBOX_VERSION,
        digest,
        Buffer.alloc(RELEASE_SIGNATURE_BYTES),
        trusted,
      ),
    ).toThrow('trusted release key')
  } finally {
    f.close()
  }
})

test('even a signed archive cannot introduce a link outside its staging tree', async () => {
  const f = await fixture()
  try {
    const contents = join(f.directory, 'contents')
    mkdirSync(contents)
    symlinkSync(f.paths.home, join(contents, 'escape'))
    const packed = Bun.spawnSync([
      'tar',
      '-czf',
      f.archive,
      '-C',
      contents,
      '.',
    ])
    expect(packed.exitCode).toBe(0)
    await f.resign()
    await expect(
      stageBundle(f.paths, { source: f.source, trustedKeys: f.trustedKeys }),
    ).rejects.toThrow('links and special modes')
    expect(readdirSync(f.paths.cache)).toEqual([])
  } finally {
    f.close()
  }
})

test('a signed archive naming a path outside its tree is refused before extraction', async () => {
  for (const [name, args] of [
    ['absolute', (contents: string) => ['-P', join(contents, 'escape')]],
    ['parent', () => ['-P', '../contents/escape']],
  ] as const) {
    const f = await fixture()
    try {
      const contents = join(f.directory, 'contents')
      mkdirSync(contents)
      writeFileSync(join(contents, 'escape'), name)
      const packed = Bun.spawnSync([
        'tar',
        '-czf',
        f.archive,
        '-C',
        contents,
        ...args(contents),
      ])
      expect(packed.exitCode).toBe(0)
      await f.resign()
      await expect(
        stageBundle(f.paths, { source: f.source, trustedKeys: f.trustedKeys }),
      ).rejects.toThrow('unsafe archive path')
      expect(readdirSync(f.paths.cache)).toEqual([])
    } finally {
      f.close()
    }
  }
})

test('names with spaces list and extract in one checked pass each', async () => {
  const f = await fixture()
  try {
    await Bun.Archive.write(
      f.archive,
      {
        'bundle.json': JSON.stringify({
          version: HERMITBOX_VERSION,
          architecture: HOST_MACHINE,
          serviceUid: 1001,
          serviceGid: 1001,
          postgres: { major: '17', version: '17.12.0' },
        }),
        'share/a name with spaces.txt': 'kept',
      },
      { compress: 'gzip' },
    )
    await f.resign()
    const staged = await stageBundle(f.paths, {
      source: f.source,
      trustedKeys: f.trustedKeys,
    })
    expect(
      readFileSync(
        join(staged.unpacked, 'share/a name with spaces.txt'),
        'utf8',
      ),
    ).toBe('kept')
    rmSync(staged.temporary, { recursive: true })
  } finally {
    f.close()
  }
})

test('an offline archive changed after its digest is never what gets listed or extracted', async () => {
  const f = await fixture()
  try {
    const staging = mkdtempSync(join(f.directory, 'staging-'))
    const files = await bundleFiles(staging, f.source)
    // Another account that can write the source directory changes the archive after the check.
    await Bun.Archive.write(
      f.archive,
      { swapped: 'unsigned' },
      { compress: 'gzip' },
    )
    expect(files.archive.startsWith(`${staging}/`)).toBe(true)
    expect(await hashFile(files.archive)).toBe(files.digest)
    const listing = Bun.spawnSync(['tar', '-tzf', files.archive], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(listing.exitCode).toBe(0)
    expect(listing.stdout.toString().split('\n')).not.toContain('swapped')
  } finally {
    f.close()
  }
})

test('an offline archive must be a regular file, not a link to one', async () => {
  const f = await fixture()
  try {
    const elsewhere = join(f.directory, 'elsewhere.tar.gz')
    renameSync(f.archive, elsewhere)
    symlinkSync(elsewhere, f.archive)
    await expect(
      stageBundle(f.paths, { source: f.source, trustedKeys: f.trustedKeys }),
    ).rejects.toThrow('must be a regular file')
    expect(readdirSync(f.paths.cache)).toEqual([])
  } finally {
    f.close()
  }
})

test('release transport refuses insecure external origins before fetching', async () => {
  const f = await fixture()
  try {
    await expect(
      bundleFiles(f.directory, undefined, 'http://example.invalid'),
    ).rejects.toThrow('HTTPS')
    expect(existsSync(join(f.directory, HOST_BUNDLE))).toBe(false)
  } finally {
    f.close()
  }
})

/** Serves the fixture's release over loopback HTTP; `cut` decides, for each archive request, how
 * many bytes it sends before the connection is reset, or undefined to send all it asks for. */
async function release(
  source: string,
  cut: (request: number) => number | undefined,
) {
  const ranges: (string | null)[] = []
  const server = createServer((socket: Socket) => {
    socket.on('error', () => {})
    socket.once('data', (data) => {
      const request = data.toString()
      const name = /^GET \/([^ ]+) /.exec(request)?.[1] ?? ''
      const bytes = readFileSync(join(source, name))
      const range = /^range: bytes=(\d+)-\r$/im.exec(request)
      if (name === HOST_BUNDLE)
        ranges.push(range ? range[0].slice(7, -1) : null)
      const from = range ? Number(range[1]) : 0
      const head = from
        ? `HTTP/1.1 206 Partial Content\r\ncontent-range: bytes ${from}-${bytes.length - 1}/${bytes.length}\r\n`
        : 'HTTP/1.1 200 OK\r\n'
      socket.write(
        `${head}content-length: ${bytes.length - from}\r\nconnection: close\r\n\r\n`,
      )
      const limit = name === HOST_BUNDLE ? cut(ranges.length) : undefined
      if (limit === undefined) {
        socket.end(bytes.subarray(from))
        return
      }
      socket.write(bytes.subarray(from, limit))
      // A reset discards what the peer has not read yet; a real cut comes after bytes were read.
      setTimeout(() => socket.resetAndDestroy(), 50)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    ranges,
    close: () => server.close(),
  }
}

test('a bundle download cut off is kept, and the next up or upgrade resumes and verifies it', async () => {
  const f = await fixture()
  const archive = readFileSync(f.archive)
  const half = Math.floor(archive.length / 2)
  // The first run's connection is cut halfway, then twice more with nothing new.
  const server = await release(f.source, (request) =>
    request <= 3 ? half : undefined,
  )
  try {
    const options = { base: server.base, trustedKeys: f.trustedKeys }
    await expect(stageBundle(f.paths, options)).rejects.toThrow(
      'it resumes where it stopped',
    )
    const kept = join(
      f.paths.cache,
      'downloads',
      `${HOST_BUNDLE}.${f.digest}.partial`,
    )
    expect(readFileSync(kept).length).toBe(half)

    // hermitbox upgrade stages through the same call, with the release it selected.
    const staged = await stageBundle(f.paths, options)
    expect(staged.digest).toBe(f.digest)
    expect(existsSync(join(staged.unpacked, 'bin/sentinel'))).toBe(true)
    expect(existsSync(kept)).toBe(false)
    expect(server.ranges).toEqual([
      null,
      `bytes=${half}-`,
      `bytes=${half}-`,
      `bytes=${half}-`,
    ])
    rmSync(staged.temporary, { recursive: true })
  } finally {
    server.close()
    f.close()
  }
})

test('a link in place of the resume directory is removed, never followed', async () => {
  const f = await fixture()
  const server = await release(f.source, () => undefined)
  const elsewhere = join(f.directory, 'elsewhere')
  try {
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'unrelated'), 'kept')
    mkdirSync(f.paths.cache, { recursive: true, mode: 0o700 })
    symlinkSync(elsewhere, join(f.paths.cache, 'downloads'))
    const staged = await stageBundle(f.paths, {
      base: server.base,
      trustedKeys: f.trustedKeys,
    })
    expect(staged.digest).toBe(f.digest)
    expect(readFileSync(join(elsewhere, 'unrelated'), 'utf8')).toBe('kept')
    expect(lstatSync(join(f.paths.cache, 'downloads')).isDirectory()).toBe(true)
    rmSync(staged.temporary, { recursive: true })
  } finally {
    server.close()
    f.close()
  }
})

test('preset choice follows privilege and the host without questions', () => {
  expect(
    selectPreset(undefined, { uid: 1001, container: true, systemd: true }),
  ).toBe('user')
  expect(
    selectPreset(undefined, { uid: 0, container: true, systemd: true }),
  ).toBe('container')
  expect(
    selectPreset(undefined, { uid: 0, container: false, systemd: true }),
  ).toBe('server')
  expect(
    selectPreset('user', { uid: 1001, container: false, systemd: true }),
  ).toBe('user')
  expect(() =>
    selectPreset(undefined, { uid: 0, container: false, systemd: false }),
  ).toThrow('ordinary user')
  expect(() => selectPreset('unknown')).toThrow('--preset')
})

test('XDG paths cannot redirect user installation beyond its home', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-xdg-'))
  const home = join(directory, 'home'),
    outside = join(directory, 'outside')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(outside)
  try {
    expect(() => userPaths({ XDG_CONFIG_HOME: outside }, home)).toThrow(
      'writes only below',
    )
    expect(
      userPaths(
        { XDG_DATA_HOME: 'relative', XDG_RUNTIME_DIR: '/run/user/1001' },
        home,
      ).data,
    ).toBe(join(home, '.local/share/hermitbox'))
    expect(
      userPaths({ XDG_RUNTIME_DIR: '/run/user/1001' }, home).runtime,
    ).toStartWith(home)
    symlinkSync(outside, join(home, '.cache'))
    expect(() => userPaths({}, home)).toThrow('Managed path')
    expect(readdirSync(outside)).toEqual([])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a server-only --domain is refused on a preset that would drop it', () => {
  expect(presetFlagProblem('user', { domain: true, image: false })).toContain(
    '--domain is for the server preset',
  )
  expect(
    presetFlagProblem('container', { domain: true, image: false }),
  ).toContain('container preset')
  expect(
    presetFlagProblem('server', { domain: true, image: false }),
  ).toBeUndefined()
  expect(
    presetFlagProblem('user', { domain: true, image: true }),
  ).toBeUndefined()
  expect(
    presetFlagProblem('user', { domain: false, image: false }),
  ).toBeUndefined()
})
