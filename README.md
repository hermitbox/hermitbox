<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes for your agents and your code, on Linux machines you own" src=".github/assets/header-light.png" width="100%">
  </picture>
</p>

<p align="center">
  <b>Sandboxes for your agents, on your machines.</b>
</p>

<p align="center">
  <a href="https://hermitbox.dev/">Website</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a> ·
  <a href="https://docs.hermitbox.dev/get-started/agents/">Use with your agent</a> ·
  <a href="https://docs.hermitbox.dev/reference/tiers/">Isolation tiers</a> ·
  <a href="LICENSE.md">Licence</a>
</p>

Give every agent its own computer to run code, open a browser and keep files in. Hermitbox runs
them on your laptop, your server or a fleet, installed with one command. The box your agent works
in is a box you can step into: open its shell, its preview URL or its desktop.

Agents work in bursts. Hermitbox isolates each one, sleeps it between bursts and copies it when
you want to try again.

## Install

```sh
curl -fsSL https://hbx.sh | sh
```

Linux (x86_64 or aarch64), as your own user, with no root and no Docker. It installs Hermitbox,
starts it, and saves credentials for the CLI, `hermitbox mcp` and the SDKs. Try it:

```sh
export PATH="$HOME/.local/bin:$PATH"
hermitbox run -- echo hello
```

### Connect your agent

Paste this into any agent that can run commands on your machine. It installs Hermitbox, connects
itself and proves it works:

```text
Install Hermitbox on this machine and connect yourself to it.
Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo.
Then add `hermitbox mcp` to your MCP settings by its absolute path (~/.local/bin/hermitbox).
It reads the credentials the installer saved, so never copy a key into a config file or this chat.
For anything else, follow https://docs.hermitbox.dev/llms.txt.
Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it.
```

Or add it to your agent:

<p>
  <a href="https://docs.hermitbox.dev/get-started/agents/#claude"><img alt="Add to Claude" src=".github/assets/add-to-claude.png" height="28"></a>
  <a href="https://docs.hermitbox.dev/get-started/agents/#cursor"><img alt="Add to Cursor" src=".github/assets/add-to-cursor.png" height="28"></a>
  <a href="https://docs.hermitbox.dev/get-started/agents/#vs-code"><img alt="Add to VS Code" src=".github/assets/add-to-vscode.png" height="28"></a>
  <a href="https://docs.hermitbox.dev/get-started/agents/#codex"><img alt="Add to Codex" src=".github/assets/add-to-codex.png" height="28"></a>
</p>

## Quickstart

Create a sandbox, run a command in it and delete it. Install the TypeScript SDK from npm:

```sh
npm install hermitbox
```

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()
console.log((await box.run('echo hello')).stdout.trim())
await box.delete()
```

Save it as `hello.mts` and run it with `node hello.mts` (Node 22.18 or later) or `bun hello.mts`.
On the machine you installed on, `new Hermitbox()` connects by itself. Elsewhere, set
`HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

<details>
<summary>Python</summary>

```sh
pip install hermitbox
```

```python
from hermitbox import Hermitbox

with Hermitbox() as hb:
    box = hb.sandbox()
    print(box.run('echo hello').stdout.strip())
    box.delete()
```

</details>

<details>
<summary>Rust</summary>

```sh
cargo add hermitbox tokio --features tokio/macros,tokio/rt-multi-thread
```

```rust
use hermitbox::Hermitbox;

#[tokio::main]
async fn main() -> hermitbox::Result<()> {
    let hb = Hermitbox::new()?;
    let sandbox = hb.sandbox().await?;
    println!("{}", sandbox.run("echo hello").await?.stdout.trim());
    sandbox.delete().await?;
    Ok(())
}
```

</details>

[TypeScript SDK](sdk/typescript/README.md) · [Python SDK](sdk/python/README.md) · [Rust SDK](sdk/rust/README.md)

## What runs in a box

- **Coding agents:** run Codex or another coding agent inside a box instead of on your laptop,
  with the strongest isolation the host offers (`hermitbox create codex`).
- **Code interpreter:** a Python kernel that stays warm between calls (`box.python()`).
- **Browser and desktop:** a browser your agent drives, or a full desktop you can watch
  (`hb.sandbox({ template: 'desktop' })`).
- **Dev environment from any repo:** point it at a Git repository and get a box with its stack
  ready (`hermitbox template from <repo>`).
- **Previews:** start a server and get its URL once it answers (`process.expose(port)`).
- **Code you didn't write:** a pull request, a customer's script, an agent's output, isolated up to
  a VM with its own kernel (`--isolation vm`).

## What a box can do

### <img src=".github/assets/crab-terminal.png" width="48" alt=""> Run commands

```ts
// A string runs through sh -c.
await box.run('ls -la /data')

// An array runs the program directly.
const result = await box.run(['ls', '-la', '/data'])
console.log(result.code) // 0
```

### <img src=".github/assets/crab-files.png" width="48" alt=""> Keep files

```ts
// Files under /data stay with the box.
await box.write('notes.txt', 'remember this')

const notes = await box.read('notes.txt')
console.log(notes) // remember this
```

### <img src=".github/assets/crab-preview.png" width="48" alt=""> Open a port

```ts
// Start a server and get its URL once it answers.
const server = await box.spawn('python3 -m http.server 3000')
const url = await server.expose(3000)
```

### <img src=".github/assets/crab-snapshot.png" width="48" alt=""> Snapshot and fork

```ts
// Save the box as it is.
const snapshot = await box.snapshot()

// Start a copy from that point.
const copy = await snapshot.fork()
```

### <img src=".github/assets/crab-desktop.png" width="48" alt=""> Browsers, desktops, Git and more

A box can also run a browser you drive over CDP and a desktop you watch in your browser. It has
Git, shells, webhooks and events too. See [native tools](docs/guides/browser-and-desktop.md) and
[the SDK reference](sdk/typescript/README.md).

## Lifecycle

Every sandbox moves through six states. Sleep stops a box's compute and keeps its files, and the
next command wakes it and has its answer in
[91 ms at p50](docs/reference/speed.md#waiting-for-a-sandbox).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/states-dark.png">
    <img alt="Sandbox states: running, starting, sleeping, resting, stopped, failed" src=".github/assets/states-light.png" width="100%">
  </picture>
</p>

```ts
// Sleep: compute stops, the data stays.
await box.sleep()

// Wake it yourself, or let the next command or connection wake it.
await box.wake()
```

## Isolation tiers

| Tier | Runs | Needs |
| --- | --- | --- |
| `process` | Native commands as your user | Linux with Landlock ABI 3 (6.2 or later) |
| `wasm` | agentOS registry packages | `x86_64` |
| `container` | Images | Docker or Podman |
| `gvisor` | Images, under gVisor | Docker with gVisor's `runsc` |
| `vm` | amd64 images with their own kernel | x86_64 with KVM |

Ask for a tier and you get it, or a refusal that names it, the tiers the host offers, why it is
off and what would turn it on. Process and container sandboxes share the host's kernel; for a
kernel of its own, ask for `vm`. See the [tier comparison](docs/reference/tiers.md) and
[VM requirements](docs/guides/virtual-machines.md).

A container needs Docker or Podman on the host, or a server install:

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

// Ask for a container from an image.
const box = await hb.sandbox({
  isolation: 'container',
  image: 'alpine:3.22',
})

// Run a command directly without a shell.
const result = await box.run(['cat', '/etc/alpine-release'])
console.log(result.stdout.trimEnd()) // 3.22.x

// Delete it when you're done.
await box.delete()
```

## On a server

With root and a domain, the installer sets up a Linux server with an HTTPS address for its API.
Point the domain's DNS A record at the server and allow TCP 443; the installer gets a TLS
certificate for the API and renews it.

```sh
curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=sandboxes.example.com sh
```

[Installation](docs/get-started/install.md) covers presets and fleets. [Operations](docs/guides/operate.md) covers
TLS, upgrades and recovery.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.png">
    <img alt="" src=".github/assets/divider-light.png" width="100%">
  </picture>
</p>

[Documentation](https://docs.hermitbox.dev/) · [Architecture](docs/reference/architecture.md) ·
[HTTP API](control/openapi/hermitbox.openapi.json) · [Contributing](CONTRIBUTING.md)

Hermitbox is open source under [AGPL-3.0-only](LICENSE.md). The SDKs, integrations, Action and
stack templates are [Apache-2.0](LICENSES/Apache-2.0.txt).
[Protocol format history](docs/reference/protocol.md#format-names).

Earlier releases, published as pryx and blocklyd, keep the licences they shipped under.
