// SPDX-License-Identifier: Apache-2.0
/** Run the app after its private database answers. Each sandbox owns its database directory. */
const { execFileSync } = require('node:child_process')
const { chownSync, existsSync, mkdtempSync, renameSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { serviceUser, postgresIdentity } = require('./service-user.cjs')
const { runApplication, withTermination } = require('./application.cjs')

async function serve(signal) {
  const [command, ...args] = process.argv.slice(2)
  if (!command) throw new Error('Missing application command')
  const data = join(__dirname, 'pgdata')
  const bin = join(__dirname, 'postgres/bin')
  const as = serviceUser(__dirname)
  const identity = postgresIdentity?.(__dirname, as) ?? {}
  const triple = process.arch === 'x64' ? 'x86_64-linux-gnu' : 'aarch64-linux-gnu'
  const lib = join(__dirname, 'postgres/debian')
  const libraryPath = [join(lib, 'usr/lib', triple), join(lib, 'lib', triple)].join(':')
  const pg = (tool, args) =>
    execFileSync(join(bin, tool), args, {
      ...as,
      stdio: 'inherit',
      env: { PATH: process.env.PATH, HOME: data, LD_LIBRARY_PATH: libraryPath, LANG: 'C', LC_ALL: 'C', ...identity },
    })
  if (!existsSync(join(data, 'PG_VERSION'))) {
    const staged = mkdtempSync(join(__dirname, '.pgdata-'))
    try {
      if (as.uid !== undefined) chownSync(staged, as.uid, as.gid)
      pg('initdb', ['-D', staged, '-U', 'hermitbox', '-A', 'trust', '-E', 'UTF8'])
      renameSync(staged, data)
    } finally {
      rmSync(staged, { recursive: true, force: true })
    }
  }
  pg('pg_ctl', [
    '-D',
    data,
    '-w',
    '-l',
    join(data, 'service.log'),
    '-o',
    "-p 5432 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''",
    'start',
  ])
  try {
    process.exitCode = await runApplication(command, args, signal)
  } finally {
    pg('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop'])
  }
}

withTermination(serve).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
