// SPDX-License-Identifier: AGPL-3.0-only
/** OpenSSH receives the per-call private key over ssh-add stdin. Only a socket and pinned
 * public host key use temporary files; the lease and local agent are revoked on exit. */
import { execFileSync, spawn } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { Hermitbox } from 'hermitbox'
import { SECOND_MS } from '../../control/src/durations.ts'
import { SSH_HOST_KEY_PATTERN } from '../../control/src/native-ssh.ts'
import { bundleBinary } from '../../deploy/local-layout.ts'

export const SSH_KEY_ALGORITHM = 'ecdsa-sha2-nistp384'
export const SSH_PQ_KEX_ALGORITHMS = [
  'mlkem768x25519-sha256',
  'sntrup761x25519-sha512',
  'sntrup761x25519-sha512@openssh.com',
] as const

export function selectPqKex(supported: readonly string[]): string {
  const available = new Set(supported.map((entry) => entry.trim()))
  const chosen = SSH_PQ_KEX_ALGORITHMS.filter((alg) => available.has(alg))
  if (chosen.length === 0) {
    throw new Error(
      'Local OpenSSH supports no post-quantum key exchange (requires OpenSSH 9.0 or newer)',
    )
  }
  return chosen.join(',')
}

export function probeClientPqKex(): string {
  const stdout = execFileSync('ssh', ['-Q', 'kex'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return selectPqKex(stdout.split(/\r?\n/))
}

type SshLease = Pick<
  import('hermitbox').SshAccess,
  'id' | 'host' | 'port' | 'user' | 'key' | 'hostKey' | 'transport'
>

export function sshClientArgs(
  lease: Omit<SshLease, 'key' | 'hostKey'>,
  socket: string,
  known: string,
  kex: string,
  args: string[],
  sandbox?: string,
): string[] {
  return [
    '-F',
    '/dev/null',
    '-p',
    String(lease.port),
    '-o',
    `IdentityAgent=${socket}`,
    '-o',
    'IdentityFile=none',
    '-o',
    `KexAlgorithms=${kex}`,
    '-o',
    `HostKeyAlgorithms=${SSH_KEY_ALGORITHM}`,
    '-o',
    `PubkeyAcceptedAlgorithms=${SSH_KEY_ALGORITHM}`,
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${known}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ForwardAgent=no',
    ...(lease.transport === 'websocket'
      ? ['-o', `ProxyCommand=${sshProxyCommand(sandbox, lease.id)}`]
      : []),
    `${lease.user}@${lease.host}`,
    ...args,
  ]
}

export async function connectSsh(
  lease: SshLease,
  args: string[],
  sandbox?: string,
) {
  if (!SSH_HOST_KEY_PATTERN.test(lease.hostKey)) {
    throw new Error(`Refused SSH host key: expected ${SSH_KEY_ALGORITHM}`)
  }
  const kex = probeClientPqKex()
  const directory = await mkdtemp(join(tmpdir(), 'hermitbox-ssh-')),
    socket = join(directory, 'agent'),
    known = join(directory, 'known_hosts')
  const agent = spawn('ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' })
  const finished = new Promise<void>((resolve) => {
    agent.once('error', resolve)
    agent.once('exit', () => resolve())
  })
  try {
    await writeFile(known, `[${lease.host}]:${lease.port} ${lease.hostKey}\n`, {
      mode: 0o600,
    })
    let ready = false
    for (let attempt = 0; attempt < 100; attempt++) {
      if (agent.exitCode !== null) break
      try {
        await access(socket)
        ready = true
        break
      } catch {
        await pause(SECOND_MS / 100)
      }
    }
    if (!ready) throw new Error('Local ssh-agent did not become ready')
    const add = spawn('ssh-add', ['-'], {
      env: { ...process.env, SSH_AUTH_SOCK: socket },
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const added = new Promise<number | null>((resolve, reject) => {
      add.once('error', reject)
      add.once('exit', resolve)
    })
    add.stdin.end(lease.key)
    if ((await added) !== 0)
      throw new Error('OpenSSH did not accept the in-memory key')
    const session = spawn(
      'ssh',
      sshClientArgs(lease, socket, known, kex, args, sandbox),
      { stdio: 'inherit' },
    )
    return await new Promise<number>((resolve, reject) => {
      session.once('error', reject)
      session.once('exit', (code) => resolve(code ?? 1))
    })
  } finally {
    agent.kill('SIGTERM')
    await finished
    await rm(directory, { recursive: true, force: true })
  }
}

export async function ssh(client: Hermitbox, id: string, args: string[]) {
  const box = await client.sandbox(id),
    lease = await box.ssh()
  try {
    process.exitCode = await connectSsh(lease, args, id)
  } finally {
    await box.ssh.revoke()
  }
}

export function sshProxyCommand(sandbox: string | undefined, lease: string) {
  if (!sandbox) throw new Error('WebSocket SSH needs its sandbox identity')
  const executable = bundleBinary('hermitbox', process.execPath)
  const source = executable.endsWith('/bun') ? [process.argv[1] as string] : []
  // OpenSSH runs ProxyCommand through a shell; every argument is literal and contains no key.
  return [executable, ...source, 'sandbox', 'ssh-proxy', sandbox, lease]
    .map((value) => `'${value.replaceAll('%', '%%').replaceAll("'", "'\\''")}'`)
    .join(' ')
}
