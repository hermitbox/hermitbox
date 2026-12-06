// SPDX-License-Identifier: Apache-2.0
/** The app builder's scripted agent: a coding agent that needs no model and no key, so CI and a
 * first try can build an app without one. It runs inside the project's sandbox, edits the project
 * as a real agent would, and prints the same JSON lines Claude Code's headless mode prints. It
 * reads the request for a few words (a name, a colour, "list"), and nothing more: it is not a
 * model, and it is not for building what a person really asks for.
 *
 *   node .app-builder/scripted-agent.mjs "<what to build>"
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const request = process.argv.slice(2).join(' ').trim()
const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
const text = (words) =>
  say({
    type: 'assistant',
    message: { content: [{ type: 'text', text: words }] },
  })
const tool = (name, input) =>
  say({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name, input }] },
  })
const COLOURS = {
  red: '#c2410c',
  orange: '#ea580c',
  green: '#15803d',
  blue: '#1d4ed8',
  purple: '#7e22ce',
  pink: '#db2777',
  teal: '#0f766e',
}

async function edit(path, contents) {
  tool('Write', { file_path: path })
  const slash = path.lastIndexOf('/')
  if (slash > 0) await mkdir(path.slice(0, slash), { recursive: true })
  await writeFile(path, contents)
}

async function previous() {
  try {
    return JSON.parse(await readFile('.app-builder/spec.json', 'utf8'))
  } catch {
    return { title: '', accent: COLOURS.blue, list: false, notes: [] }
  }
}

function plan(spec) {
  const named = request.match(
    /\b(?:called|named|titled)\s+["']?(.+?)(?=\s+(?:in|with|that|and)\b|["'.,]|$)/i,
  )
  const colour = Object.keys(COLOURS).find((name) =>
    new RegExp(`\\b${name}\\b`, 'i').test(request),
  )
  return {
    title:
      named?.[1]?.trim() ||
      spec.title ||
      request.replace(/^(make|build|create)\s+(me\s+)?(an?\s+)?/i, '') ||
      'My app',
    accent: colour ? COLOURS[colour] : spec.accent,
    list:
      spec.list || /\b(list|todo|items?|save|database|notes)\b/i.test(request),
    notes: [...spec.notes, request].slice(-5),
  }
}

const page = (spec) => `import { useEffect, useState } from 'react'

// Vite keeps the base it was given, so a preview path without its closing slash is joined with one.
const api = \`\${import.meta.env.BASE_URL.replace(/\\/?$/, '/')}api/items\`

// While the database starts (after a wake or a restore) the API answers an error, not a list.
const listOf = (value) => (Array.isArray(value) ? value : [])

export default function App() {
  const [items, setItems] = useState([])
  const [draft, setDraft] = useState('')
  const list = ${spec.list}
  useEffect(() => {
    if (list) fetch(api).then((r) => r.json()).then(listOf).then(setItems).catch(() => {})
  }, [list])
  async function add(event) {
    event.preventDefault()
    if (!draft.trim()) return
    const response = await fetch(api, { method: 'POST', body: draft })
    setItems(listOf(await response.json()))
    setDraft('')
  }
  return (
    <main style={{ fontFamily: 'system-ui', maxWidth: 560, margin: '48px auto', padding: 16 }}>
      <h1 style={{ color: ${JSON.stringify(spec.accent)} }}>{${JSON.stringify(spec.title)}}</h1>
      <p>Built in a Hermitbox sandbox by the app builder's scripted agent.</p>
      {list && (
        <form onSubmit={add} style={{ display: 'flex', gap: 8 }}>
          <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add an item" style={{ flex: 1, padding: 8 }} />
          <button style={{ background: ${JSON.stringify(spec.accent)}, color: 'white', border: 0, padding: '8px 16px' }}>Add</button>
        </form>
      )}
      {list && <ul>{items.map((item) => <li key={item.id}>{item.text}</li>)}</ul>}
    </main>
  )
}
`

// The project's API, served by its own dev server, keeps its items in the sandbox's database.
const API = `import { execFile } from 'node:child_process'

const psql = process.env.APP_PSQL || '/data/.hermitbox/services/postgres/bin/psql'
const SETUP = 'CREATE TABLE IF NOT EXISTS items (id serial PRIMARY KEY, text text NOT NULL);'
const LIST = "SELECT coalesce(json_agg(items ORDER BY id), '[]') FROM items;"

function sql(script, variables = {}) {
  const args = [process.env.DATABASE_URL, '-XAtq', '-v', 'ON_ERROR_STOP=1', '-f', '-']
  for (const [name, value] of Object.entries(variables)) args.push('-v', \`\${name}=\${value}\`)
  return new Promise((resolve, reject) => {
    const child = execFile(psql, args, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())))
    child.stdin.end(script)
  })
}

export function itemsApi() {
  return {
    name: 'items-api',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        if (!request.url?.split('?')[0].endsWith('/api/items')) return next()
        try {
          let body = ''
          for await (const chunk of request) body += chunk
          const insert = request.method === 'POST' ? "INSERT INTO items (text) VALUES (:'text');" : ''
          const out = await sql(SETUP + insert + LIST, insert ? { text: body.slice(0, 500) } : {})
          response.setHeader('content-type', 'application/json')
          response.end(out)
        } catch (error) {
          response.statusCode = 500
          response.end(JSON.stringify({ error: String(error.message) }))
        }
      })
    },
  }
}
`

const CONFIG = `import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { itemsApi } from './api.mjs'

export default defineConfig({ plugins: [react(), itemsApi()], base: \`\${process.env.HERMITBOX_PREVIEW_PATH || ''}/\` })
`

if (!request) {
  say({ type: 'result', is_error: true, result: 'Tell me what to build.' })
  process.exit(1)
}
const spec = plan(await previous())
text(
  `I'll build "${spec.title}"${spec.list ? ' with a list saved in the database' : ''}.`,
)
tool('Read', { file_path: 'src/App.jsx' })
await readFile('src/App.jsx', 'utf8')
if (spec.list) {
  await edit('api.mjs', API)
  await edit('vite.config.mjs', CONFIG)
}
await edit('src/App.jsx', page(spec))
await edit('.app-builder/spec.json', `${JSON.stringify(spec, null, 2)}\n`)
text('Done. The preview reloads by itself.')
say({ type: 'result', is_error: false, result: `Built "${spec.title}".` })
