// SPDX-License-Identifier: Apache-2.0
/** A local MongoDB process and editable inventory query using the official shell's Node runtime. */
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } = require('node:fs')
const http = require('node:http')
const { join, resolve } = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')
const { serviceUser } = require('./service-user.cjs')

function uriFor(socket) {
  return `mongodb://${encodeURIComponent(socket)}/hermitbox?directConnection=true&serverSelectionTimeoutMS=2000`
}

async function seed(db) {
  const meta = db.getCollection('hermitbox_seed')
  if (await meta.findOne({ _id: 'inventory-v1' })) return
  const inventory = db.getCollection('inventory')
  for (const [item, quantity] of [['apples', 3], ['pears', 5]]) {
    await inventory.updateOne({ _id: item }, { $setOnInsert: { item, quantity } }, { upsert: true })
  }
  await meta.updateOne({ _id: 'inventory-v1' }, { $setOnInsert: { seeded: true } }, { upsert: true })
}

async function run(connect, handle) {
  const home = resolve(process.env.HERMITBOX_MONGODB_STATE || '.hermitbox/mongodb')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const as = serviceUser(home, 'mongodb')
  if (as.uid !== undefined) chownSync(home, as.uid, as.gid)
  const data = join(home, 'data')
  mkdirSync(data, { recursive: true, mode: 0o700 })
  if (as.uid !== undefined) chownSync(data, as.uid, as.gid)
  const runtime = mkdtempSync(join(home, 'run-'))
  if (as.uid !== undefined) chownSync(runtime, as.uid, as.gid)
  const socket = join(runtime, 'db.sock')
  const child = spawn('mongod', ['--bind_ip', socket, '--nounixsocket', '--dbpath', data,
    '--wiredTigerCacheSizeGB', '0.25', '--setParameter', 'diagnosticDataCollectionEnabled=false',
    '--logpath', join(home, 'mongod.log'), '--logappend'], { ...as, stdio: 'inherit' })
  let failed
  const ended = new Promise(resolve => {
    child.once('error', error => { failed = error; resolve() })
    child.once('exit', resolve)
  })
  let stopping = false
  let notify
  const stop = new Promise(resolve => { notify = resolve })
  const terminate = () => { stopping = true; notify() }
  process.once('SIGTERM', terminate)
  process.once('SIGINT', terminate)
  let db
  let task
  try {
    const deadline = Date.now() + 60_000
    while (!db) {
      if (stopping) return
      if (failed) throw failed
      if (child.exitCode !== null || child.signalCode || Date.now() >= deadline) throw new Error('MongoDB did not become ready on its private socket')
      if (existsSync(socket)) {
        try { db = await connect(uriFor(socket)) } catch { /* The socket may exist before WiredTiger is ready. */ }
      }
      if (!db) await sleep(100)
    }
    await db.runCommand({ ping: 1 })
    await seed(db)
    symlinkSync(socket, join(runtime, 'active'))
    renameSync(join(runtime, 'active'), join(home, 'db.sock'))
    task = handle(db, stop)
    const result = await Promise.race([task.then(() => 'finished'), ended.then(() => 'exited')])
    if (result === 'exited' && !stopping) throw new Error('MongoDB exited while the project was running')
  } finally {
    process.removeListener('SIGTERM', terminate)
    process.removeListener('SIGINT', terminate)
    notify()
    try {
      if (task) await task.catch(() => {})
      if (db) await db.getMongo().close()
    } finally {
      if (!failed && child.exitCode === null && !child.signalCode) {
        child.kill('SIGTERM')
        const deadline = setTimeout(() => child.kill('SIGKILL'), 15_000)
        try { await ended } finally { clearTimeout(deadline) }
      }
      rmSync(runtime, { recursive: true, force: true })
    }
  }
}

async function query(db) {
  const { filter = {}, projection = {}, sort = {} } = JSON.parse(readFileSync('query.json', 'utf8'))
  const result = await db.runCommand({ find: 'inventory', filter, projection, sort, limit: 100, batchSize: 100,
    singleBatch: true, maxTimeMS: 5000 })
  return { rows: result.cursor.firstBatch }
}

async function preview(db, stop) {
  const web = http.createServer(async (req, res) => {
    if (req.method !== 'GET' || new URL(req.url, 'http://localhost').pathname !== '/') {
      res.writeHead(404).end()
      return
    }
    try {
      const result = await query(db)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(result))
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Project query failed' }))
    }
  })
  web.listen(Number(process.env.PORT || 8000), '127.0.0.1')
  await once(web, 'listening')
  try { await stop } finally { await new Promise(resolve => web.close(resolve)) }
}

module.exports = { run, query, preview }
