<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/header-dark.png">
    <img alt="hermitbox: sandboxes on Linux hosts you own" src=".github/assets/header-light.png" width="100%">
  </picture>
</p>

<p align="center">
  <b>Sandboxes on Linux hosts you own.</b><br>
  Process, Wasm, container, gVisor or Firecracker VM, with one API for commands, files, browsers and desktops.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/tiers.md">Isolation tiers</a> ·
  <a href="docs/compare.md">Capabilities</a> ·
  <a href="LICENSE.md">Licence</a>
</p>

## Install

On x86_64 or aarch64 Linux, as an ordinary user. This preset needs neither root nor Docker; process
sandboxes share your UID, so run trusted work.

```sh
curl -fsSL https://hbx.sh | sh
```

On first start, hermitbox prints its API URL, key and capabilities. Try
`~/.local/bin/hermitbox run -- echo hello`. [Installation](docs/install.md) covers presets and
fleets. [Operations](docs/operations.md) covers TLS, upgrades and recovery.

Or hand it to your agent: paste this prompt into any agent that can run commands on your machine.

```text
Install Hermitbox on this machine and connect yourself to it. Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo; it asks nothing and starts a local Hermitbox. Then add `hermitbox mcp` to your own MCP settings by its absolute path (`~/.local/bin/hermitbox`, with ~ expanded). It reads the credentials the installer saved, so never copy a key into a config file or this chat. For anything else, follow https://docs.hermitbox.dev/llms.txt. Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it. If a capability is off on this machine, tell me what `hermitbox doctor` says would turn it on.
```

Or add it to your agent in one step ([Use with your agent](docs/agents.md)):

<p>
  <a href="docs/agents.md#claude"><img alt="add to Claude" src=".github/assets/add-to-claude.png" height="28"></a>
  <a href="docs/agents.md#cursor"><img alt="add to Cursor" src=".github/assets/add-to-cursor.png" height="28"></a>
  <a href="docs/agents.md#vs-code"><img alt="add to VS Code" src=".github/assets/add-to-vscode.png" height="28"></a>
  <a href="docs/agents.md#codex"><img alt="add to Codex" src=".github/assets/add-to-codex.png" height="28"></a>
  <a href="docs/agents.md#chatgpt"><img alt="add to ChatGPT" src=".github/assets/add-to-chatgpt.png" height="28"></a>
</p>

### On a server

Point the domain’s DNS A record at the server and allow inbound TCP 443. The installer starts
hermitbox and obtains a TLS certificate for its API. hermitbox renews it automatically.

```sh
curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=sandboxes.example.com sh
```

## Quickstart

Install `hermitbox-*.tgz` from the [release assets](https://github.com/hermitbox/hermitbox/releases/latest).
Export the URL and key the installer prints as `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

```ts
import { Hermitbox } from 'hermitbox'
const { HERMITBOX_API_URL: url, HERMITBOX_API_KEY: key } = process.env
if (!url || !key) throw new Error('Set HERMITBOX_API_URL and HERMITBOX_API_KEY')
const hermitbox = new Hermitbox({ url, key })
const box = await hermitbox.sandbox()
try {
  const result = await box.run(['echo', 'hello'])
  if (result.code !== 0) throw new Error(result.stderr)
  console.log(result.stdout.trimEnd())
} finally { await box.delete() }
```

<details>
<summary>Python</summary>

```python
import os
from hermitbox import Hermitbox
with Hermitbox(url=os.environ['HERMITBOX_API_URL'], key=os.environ['HERMITBOX_API_KEY']) as hermitbox:
    box = hermitbox.sandbox()
    try:
        result = box.run('echo hello')
        print(result.stdout)
    finally: box.delete()
```

</details>

## One crab, one box

Every sandbox is a hermit crab in a cardboard box. What the crab is doing is the sandbox's state.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/states-dark.png">
    <img alt="Sandbox states: running, starting, sleeping, resting, stopped, failed" src=".github/assets/states-light.png" width="100%">
  </picture>
</p>

Sleep idle boxes, wake them on the next connection or call, snapshot and fork them, move them
between your hosts, and let TTLs and idle timeouts clean up.

## What's in the box

<table>
  <tr><td align="center"><img src=".github/assets/crab-terminal.png" width="96" alt=""></td>
    <td><b>Commands and shells</b><br><code>run</code>, <code>stream</code> and <code>spawn</code>; stdin, signals, PTYs and persistent shells.</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-files.png" width="96" alt=""></td>
    <td><b>Files</b><br>Read, write and move persistent data under <code>/data</code>; sync a directory by content.</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-desktop.png" width="96" alt=""></td>
    <td><b>Browser and desktop</b><br>A browser with CDP, and X11 desktops over noVNC (<a href="docs/native-tools.md">native tools</a>).</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-preview.png" width="96" alt=""></td>
    <td><b>Ports and previews</b><br>Publish a port and get a token-protected preview URL.</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-snapshot.png" width="96" alt=""></td>
    <td><b>Snapshot and fork</b><br>Snapshot a box, fork it, or build templates from code.</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-git.png" width="96" alt=""></td>
    <td><b>Git</b><br>Clone, commit and push, with a one-call credential helper.</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-webhook.png" width="96" alt=""></td>
    <td><b>Events and webhooks</b><br>Lifecycle events, metrics, and signed webhooks.</td></tr>
  <tr><td align="center"><img src=".github/assets/crab-moving.png" width="96" alt=""></td>
    <td><b>Your hosts</b><br>Linux machines you own, from one node to a fleet.</td></tr>
</table>

## Choose the walls

Process runs native commands. Wasm runs agentOS registry packages. Container and gVisor run images.
On x86_64 Linux with KVM, Firecracker VMs run amd64 images with their own kernel. Ordinary-user
VMs can sleep with memory after the start test passes. Root's isolated `hermitboxd-vm-worker.service`
sleeps VMs without memory and boots from the saved disk on wake. [VM requirements](docs/vm.md),
[tier comparison](docs/tiers.md).

The container example needs a supported Docker or Podman engine, or a server preset, whose
sandboxes are containers.

```ts
import { Hermitbox } from 'hermitbox'
const { HERMITBOX_API_URL: url, HERMITBOX_API_KEY: key } = process.env
if (!url || !key) throw new Error('Set HERMITBOX_API_URL and HERMITBOX_API_KEY')
const hermitbox = new Hermitbox({ url, key })
const alpine = await hermitbox.sandbox({ isolation: 'container', image: 'alpine:3.22' })
try { console.log((await alpine.run(['cat', '/etc/alpine-release'])).stdout.trimEnd()) }
finally { await alpine.delete() }
```

A request that names an isolation or a capability gets it, or a refusal that says what the host is
missing.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.png">
    <img alt="" src=".github/assets/divider-light.png" width="100%">
  </picture>
</p>

[TypeScript](sdk/typescript/README.md) · [Python](sdk/python/README.md) ·
[Documentation](docs/README.md) · [Architecture](docs/architecture.md) ·
[Contributing](CONTRIBUTING.md).
The [OpenAPI document](control/openapi/hermitbox.openapi.json) defines the HTTP API.

Hermitbox is open source under [AGPL-3.0-only](LICENSE.md); the SDKs, integrations, Action and stack
templates are [Apache-2.0](LICENSES/Apache-2.0.txt) · [Protocol format history](docs/protocol.md#format-names).

Earlier releases, published as pryx and blocklyd, keep the licences they shipped under.
