/**
 * The page's text: the MCP URL this Worker serves, and the ways to add it to
 * an agent, filled in from /api/config so a copy on another account shows
 * its own address.
 */
const $ = (id) => document.getElementById(id)

const config = await (await fetch('/api/config')).json()
const url = config.url
const l = config.limits
const minutes = (ms) => `${Math.round(ms / 60000)} minutes`

$('url').textContent = url
$('claude').textContent = `claude mcp add --transport http hermitbox ${url}`
$('json').textContent = JSON.stringify(
  { mcpServers: { hermitbox: { url } } },
  null,
  2,
)
$('prompt').textContent =
  `Add the remote MCP server ${url} to yourself as "hermitbox" (HTTP transport; it signs in with OAuth in my browser). ` +
  'Then use its tools to run a command on the Linux machine it gives you, snapshot it, and show me sandbox_list.'
$('cursor').href =
  `cursor://anysphere.cursor-deeplink/mcp/install?name=hermitbox&config=${btoa(JSON.stringify({ url }))}`
$('vscode').href =
  `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'hermitbox', type: 'http', url }))}`
$('limits').textContent =
  `Each sign-in gets one machine (${l.memoryMiB} MiB of memory, ${l.diskBytes / 1048576} MiB of disk, one CPU, no network) and may fork it into ${l.machinesPerSignIn - 1} more. ` +
  `A machine keeps ${l.snapshots} snapshots, runs its kernel at most ${minutes(l.awakeMs)} in all and sleeps after ${Math.round(l.idleMs / 1000)} seconds unused. ` +
  `Everything is deleted ${minutes(l.lifetimeMs)} after the sign-in. A sign-in takes a Turnstile check; the demo takes ${l.signInsPerHour} an hour.`

for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = async () => {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent)
    const was = button.textContent
    button.textContent = 'copied'
    setTimeout(() => {
      button.textContent = was
    }, 1200)
  }
}
