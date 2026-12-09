---
title: Ports and previews
description: Give a server in a sandbox a URL once it answers, list its addresses, get its MCP URL, wait for a template's preview, and cut it off the internet.
---

# Ports and previews

Start a server in a sandbox and get its URL once it answers, list the addresses a sandbox has, hand
an agent its MCP URL, and turn its outbound internet on or off.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const server = await box.spawn('python3 -m http.server 8000')
const url = await server.expose(8000)
console.log(url) // https://sb_…-8000.example.com
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

server = box.spawn('python3 -m http.server 8000')
url = server.expose(8000)
print(url)  # https://sb_…-8000.example.com
```

```rust
use hermitbox::{Hermitbox, PortWaitOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let server = sandbox.spawn("python3 -m http.server 8000").await?;
let url = server.expose(8000, PortWaitOptions::new()).await?;
println!("{url}"); // https://sb_…-8000.example.com
```

| Method | What it does |
| --- | --- |
| [`process.expose(port)`](#give-a-server-a-url) | Waits until a process listens on a port, then gives it a URL |
| [`box.expose(port)`](#give-a-port-a-url-now) | Gives a port in the sandbox a URL at once |
| [`box.unexpose(port)`](#give-a-port-a-url-now) | Takes the URL away |
| [`box.endpoints()`](#list-its-addresses) | Lists the ports the sandbox was created with and their addresses |
| [`box.previewUrl`](#wait-for-a-template-preview) | A template's preview URL, once it is ready |
| [`box.preparePreview()`](#wait-for-a-template-preview) | Waits for a template's server, then gives it a URL |
| [`box.mcpUrl()`](#get-its-mcp-url) | A URL an MCP client can use to work in this sandbox |
| [`box.network(mode)`](#turn-the-internet-on-or-off) | Turns outbound internet on or off |

## Give a server a URL

`process.expose(port, options)` waits until the process listens on the port, then gives the port a
URL and returns it. If the process exits first, it fails at once with `process_exited` instead of
waiting out the timeout.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const server = await box.spawn('npm run dev')
const url = await server.expose(3000, {
  mode: 'http',
  path: '/health',
  timeout: '1m',
})
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

server = box.spawn('npm run dev')
url = server.expose(
    3000,
    mode='http',
    path='/health',
    timeout='1m',
)
```

```rust
use hermitbox::{Hermitbox, PortWaitMode, PortWaitOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let server = sandbox.spawn("npm run dev").await?;
let url = server
    .expose(
        3000,
        PortWaitOptions::new()
            .mode(PortWaitMode::Http)
            .path("/health")
            .timeout(60),
    )
    .await?;
```

It takes the same options as [`waitForPort`](commands.md#wait-until-it-is-ready): `mode`, `path`,
`status` and `timeout`, 30 seconds by default.

| Error code | When |
| --- | --- |
| `process_exited` | The process exited before the port answered |
| `wait_timeout` | The timeout passed first |
| `no_spare_port` | The sandbox has no spare port left |

## Give a port a URL now

`box.expose(port)` gives a port a URL at once and returns it, whether or not anything listens on it
yet, so you can hand the URL out before the server is up. `box.unexpose(port)` takes it away and
closes the connections it carries.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const url = await box.expose(3000)
await box.unexpose(3000)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

url = box.expose(3000)
box.unexpose(3000)
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let url = sandbox.expose(3000).await?;
sandbox.unexpose(3000).await?;
```

The URL is `https://<sandbox-id>-<port>.<domain>` on an install with its own domain, or
`<origin>/sandboxes/<sandbox-id>/ports/<port>` on a server or the release image. A connection to
it wakes a sleeping sandbox.

Each `expose` takes one of the sandbox's spare ports, three unless you set `sparePorts` when you
[create it](sandboxes.md#create-a-sandbox). With none left it fails with `no_spare_port` (409);
`unexpose` frees one. Nothing restarts when you expose or unexpose a port.

## List its addresses

`box.endpoints()` lists the ports named in the sandbox's `ports` option when it was created, with
the host and port each is reachable on.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

for (const endpoint of await box.endpoints())
  console.log(endpoint.name, endpoint.hostname ?? endpoint.host, endpoint.port)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

for endpoint in box.endpoints():
    print(endpoint['name'], endpoint['host'], endpoint['port'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

for endpoint in sandbox.endpoints().await? {
    println!("{} {} {}", endpoint.name, endpoint.host, endpoint.port);
}
```

| Field | What it is |
| --- | --- |
| `name` | The name the `ports` option gave it |
| `host`, `port` | Where it listens on the node's network |
| `hostname`, `publicPort` | Its public address, for a port created with `audience: 'public'` |
| `protocol` | `tcp` or `udp` |

A private port is reachable only on the private network between your machines.

## Wait for a template preview

A sandbox made from a template that serves an app, such as a web framework's dev server, has a
preview. `hb.sandbox({ template })` and `snapshot.fork()` wait until it is ready and set
`box.previewUrl`. Call `box.preparePreview()` yourself after a `start()` or a `wake()`, or with a
`timeout` to stop waiting sooner.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const box = await hb.sandbox({ template: 'vite-react' })
console.log(box.previewUrl)

await box.stop()
await box.start()
await box.preparePreview({ timeout: '1m' })
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

box = hb.sandbox(template='vite-react')
print(box.preview_url)

box.stop()
box.start()
box.prepare_preview(timeout='1m')
```

```rust
use hermitbox::{Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;

let sandbox = hb
    .create_sandbox(SandboxOptions::new().template("vite-react"))
    .await?;
println!("{:?}", sandbox.preview_url().await);

sandbox.stop().await?;
sandbox.start().await?;
sandbox.prepare_preview(Some(60.into())).await?;
```

`preparePreview` runs the template's own readiness check inside the sandbox, then exposes its port.
It does nothing for a sandbox without a preview. A check that fails, or a sandbox that isn't
running, fails with `template_not_ready`, and `details.sandboxId` names the sandbox so you can
inspect it. It waits up to 10 minutes.

## Get its MCP URL

`box.mcpUrl()` returns a URL that any MCP client can connect to, to run commands and work with
files in this sandbox alone.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const url = await box.mcpUrl()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

url = box.mcp_url()
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let url = sandbox.mcp_url().await?;
```

The URL carries a short-lived credential for this sandbox only. Anyone with it can work in the
sandbox until it expires, so hand it only to the agent that needs it.
[MCP tools](../reference/mcp.md) lists what it offers.

## Turn the internet on or off

`box.network('none')` cuts the sandbox off from the internet, and `box.network('internet')` turns
it back on. Its data stays, and you can still reach it through the edge and run commands in it.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.network('none')
console.log(box.networkMode) // none
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.network('none')
print(box.network_mode)  # none
```

```rust
use hermitbox::{Hermitbox, NetworkMode};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let view = sandbox.network(NetworkMode::None).await?;
println!("{:?}", view.network); // Some(None)
```

Changing the network replaces the sandbox's compute, so running processes and terminals end. A
host that can't enforce `none` for the sandbox's tier refuses it and says what is missing. To
start with no internet, pass `network: 'none'` when you create the sandbox.

## Next steps

- [Commands](commands.md#start-a-process): start the server you expose.
- [Sleep and wake](lifecycle.md): what happens to a URL while its sandbox sleeps.
- [Security model](../concepts/security.md): what the edge sees and who can reach a port.
