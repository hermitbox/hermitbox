---
title: Sandboxes
description: Create a sandbox from the host's default tier, an image, a template or a snapshot, find it again by ID or name, list your project's sandboxes and delete them.
---

# Sandboxes

Create a sandbox on the host's default tier or from an image, a template or a snapshot, then find
it again by its ID or name, list your project's sandboxes, and delete them when you're done.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

// A container from an image, with a name you can find it by later.
const box = await hb.sandbox({
  isolation: 'container',
  image: 'node:22',
  name: 'build-42',
})
console.log(box.id, box.state) // sb_… running
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

# A container from an image, with a name you can find it by later.
box = hb.sandbox(
    isolation='container',
    image='node:22',
    name='build-42',
)
print(box.id, box.state)  # sb_… running
```

```rust
use hermitbox::{Hermitbox, Isolation, SandboxOptions};

let hb = Hermitbox::new()?;

// A container from an image, with a name you can find it by later.
let sandbox = hb
    .create_sandbox(
        SandboxOptions::new()
            .isolation(Isolation::Container)
            .image("node:22")
            .name("build-42"),
    )
    .await?;
println!("{} {:?}", sandbox.id(), sandbox.state().await); // sb_… Running
```

| Method | What it does |
| --- | --- |
| [`hb.sandbox(options)`](#create-a-sandbox) | Creates a sandbox |
| [`hb.sandbox(id)`](#find-a-sandbox-by-id) | Finds one by its ID and wakes it if it sleeps |
| [`hb.sandbox({ name })`](#find-a-sandbox-by-name) | Finds one by its name |
| [`hb.sandboxes(filters)`](#list-sandboxes) | Lists your project's sandboxes by label, state or name |
| [`hb.run(image, command)`](#run-one-command-and-delete) | Creates a sandbox, runs one command and deletes it |
| [`box.id`, `box.state` and the rest](#read-what-a-sandbox-is) | What a sandbox is, as last read |
| [`box.refresh()`](#refresh-its-state) | Reads its state again |
| [`box.delete()`](#delete-a-sandbox) | Deletes it, with its data and snapshots |

## Create and find

### Create a sandbox

`hb.sandbox(options)` creates a sandbox and returns it once it runs. With no options it uses the
host's default tier, which needs no image.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

// The host's default tier, with an environment variable and a label.
const box = await hb.sandbox({
  env: { NODE_ENV: 'test' },
  labels: { team: 'ci' },
  ttl: '2h',
})
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

# The host's default tier, with an environment variable and a label.
box = hb.sandbox(
    env={'NODE_ENV': 'test'},
    labels={'team': 'ci'},
    ttl='2h',
)
```

```rust
use hermitbox::{Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;

// The host's default tier, with an environment variable and a label.
let sandbox = hb
    .create_sandbox(
        SandboxOptions::new()
            .env_var("NODE_ENV", "test")
            .label("team", "ci")
            .ttl(7200),
    )
    .await?;
```

Every option is optional. Python passes them as keyword arguments with the names below
(`sparePorts=1`); Rust has a `SandboxOptions` method for each, in snake case (`.spare_ports(1)`).

#### What it starts from

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `isolation` | `'process'`, `'wasm'`, `'container'`, `'gvisor'` or `'vm'` | the host's default | The tier. You get this tier or a refusal that says what is missing |
| `image` | string | none | A container image, such as `node:22`, for `container`, `gvisor` and `vm` |
| `template` | string | none | A template's name; the sandbox starts as the template left it |
| `snapshot` | string | none | A snapshot's ID to start from (or use [`snapshot.fork()`](snapshots.md#fork-a-snapshot)) |
| `packages` | string[] | none | Packages to add on the `wasm` tier |
| `repo` | string | none | A Git repository to clone into `repo/` before the call returns ([Git](git.md)) |
| `branch` | string | the default branch | The branch of `repo` to clone |
| `token` | string | none | An HTTPS token for a private `repo`, used for that clone only |
| `start` | boolean | `true` | `false` creates it stopped |

#### Who can find it

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `name` | string | none | A name unique in your project, to find it by |
| `labels` | object of strings | `{}` | Labels to list and filter by |
| `metadata` | object | none | Any JSON you want to keep with it |

#### What runs inside

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `env` | object of strings | `{}` | Environment variables for every command |
| `secrets` | object of strings | `{}` | Environment variables that never appear in its view, logs or events |
| `workdir` | string | the data directory | An absolute folder where commands start |
| `user` | string | the image's | A numeric user ID to run as, on tiers that take one |
| `entrypoint` | string[] | a command that keeps it running | The main command of an image |
| `processes` | `{ name, command, readyPort? }[]` | none | Up to 8 commands kept running beside the entrypoint, started on every boot (not in Rust's builder) |
| `services` | `['postgres']` or `['redis']` | none | A database a compatible template starts beside your code |
| `restart` | `{ policy, maxRetries }` | none | Restart the entrypoint on failure |
| `requiredTools` | `['desktop']`, `['ssh']` | none | Place it only where the desktop or SSH tools are installed |
| `require` | guarantee[] | none | Guarantees it must have, such as `own-kernel` or `memory-limit` |

#### Size and network

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `units` | number | 1 | Size, in units of memory and CPU (512 MiB and 250 CPU millis each, unless the operator changed them) |
| `resources` | `{ memoryMb, cpuMillis, … }` | from `units` | Memory and CPU in exact amounts |
| `ports` | `{ name, port, audience }[]` | `[]` | Ports to open at creation ([Ports and previews](ports.md)) |
| `sparePorts` | number | 3 | Ports you can open later with `box.expose` |
| `network` | `'internet'` or `'none'` | `'internet'` | `'none'` cuts it off the network |
| `egress` | `{ allow, deny }` | none | Hostnames it may reach, where the host enforces them |
| `egressAddresses` | `{ allow, deny }` | none | Address ranges and ports it may reach |
| `mounts` | `{ bucket, path, credentials, readOnly }[]` | none | S3 buckets to mount as folders |
| `region` | string | `'default'` | Which machines may run it |

#### Timers

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `ttl` | duration | your project's ceiling | Deletes it this long after creation |
| `idle` | duration | your project's ceiling | Sleeps it after this long without activity |
| `autoDelete` | boolean | `false` | With `idle`, deletes it instead of sleeping it |
| `idempotencyKey` | string | a new one per call | The same key twice creates one sandbox (`key=` in Python) |

Returns the sandbox. Fails with `no_room` when no machine offers what you asked for, naming what
is missing, and with `limit_exceeded` over a project limit. When a `repo` clone or a template's
start fails, the sandbox is kept for you to inspect and the error's `details.sandboxId` names it.

### Find a sandbox by ID

`hb.sandbox(id)` returns a sandbox you created before, by its ID. A sleeping or resting one wakes,
unless you pass `wake: false`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const box = await hb.sandbox('<sandbox-id>')

// Look without waking it.
const asleep = await hb.sandbox('<sandbox-id>', { wake: false })
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

box = hb.sandbox('<sandbox-id>')

# Look without waking it.
asleep = hb.sandbox('<sandbox-id>', wake=False)
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;

let sandbox = hb.get_sandbox("<sandbox-id>").await?;

// Look without waking it.
let asleep = hb.get_sandbox_with("<sandbox-id>", false).await?;
```

Fails with `not_found` when your project has no sandbox with that ID.

### Find a sandbox by name

`hb.sandbox({ name })` returns the sandbox with that name, and wakes it like a lookup by ID.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const box = await hb.sandbox({ name: 'build-42' })
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

box = hb.sandbox(name='build-42')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;

let sandbox = hb.sandbox_by_name("build-42").await?;
```

A name alone looks a sandbox up; a name with any other option creates one. Fails with
`not_found` when no sandbox has that name.

### List sandboxes

`hb.sandboxes(filters)` lists your project's sandboxes. Each filter narrows the list.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const boxes = await hb.sandboxes({
  labels: { team: 'ci' },
  state: 'running',
})
console.log(boxes.map((box) => box.id)) // [ 'sb_…', 'sb_…' ]
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

boxes = hb.sandboxes(labels={'team': 'ci'}, state='running')
print([box.id for box in boxes])  # ['sb_…', 'sb_…']
```

```rust
use hermitbox::{Hermitbox, SandboxFilters, SandboxState};

let hb = Hermitbox::new()?;

let boxes = hb
    .sandboxes(
        SandboxFilters::new()
            .label("team", "ci")
            .state(SandboxState::Running),
    )
    .await?;
```

| Filter | Type | What it keeps |
| --- | --- | --- |
| `labels` | object of strings | Sandboxes that carry all of these labels |
| `state` | a state, such as `'running'` | Sandboxes in that state |
| `name` | string | The sandbox with that name |

Listing never wakes a sandbox.

### Run one command and delete

`hb.run(image, command, options)` creates a sandbox from an image, runs one command, deletes the
sandbox, and returns the command's result.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const result = await hb.run('alpine:3.22', ['cat', '/etc/alpine-release'])
console.log(result.stdout) // 3.22.0
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

result = hb.run('alpine:3.22', ['cat', '/etc/alpine-release'])
print(result.stdout)  # 3.22.0
```

```rust
use hermitbox::{Hermitbox, RunOptions};

let hb = Hermitbox::new()?;

let result = hb
    .run("alpine:3.22", ["cat", "/etc/alpine-release"], RunOptions::new())
    .await?;
println!("{}", result.stdout); // 3.22.0
```

It takes the same options as [`box.run`](commands.md#run-a-command). The sandbox is deleted even
when the command fails.

## Work with a sandbox

### Read what a sandbox is

A sandbox's properties hold what it was when you last read it.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

console.log(box.id) // sb_…
console.log(box.state) // running
console.log(box.isolation) // container
console.log(box.networkMode) // internet
console.log(box.labels) // { team: 'ci' }
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

print(box.id)  # sb_…
print(box.state)  # running
print(box.isolation)  # container
print(box.network_mode)  # internet
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

println!("{}", sandbox.id()); // sb_…
println!("{:?}", sandbox.state().await); // Running
println!("{:?}", sandbox.isolation().await); // Container
println!("{:?}", sandbox.network_mode().await); // Internet
```

| Property | What it holds |
| --- | --- |
| `id` | Its ID, the same in the CLI and the HTTP API |
| `state` | `creating`, `starting`, `running`, `sleeping`, `stopped`, `resting`, `restoring` or `failed` |
| `isolation` | Its tier, fixed for its life |
| `networkMode` | `internet` or `none` |
| `guarantees` | Each guarantee it has, such as `own-kernel: true` |
| `backend` | The engine that runs it, and whether that engine is rootless |
| `units` | Its size in units |
| `labels` | Its labels (TypeScript only; `box.toJSON()` holds all of it) |
| `previewUrl` | Its template's preview URL, once ready ([Ports and previews](ports.md#wait-for-a-template-preview)) |

`box.toJSON()` (`box.view()` in Rust) returns the whole record, including `name`, `metadata`,
`endpoints` and its timers.

### Refresh its state

`box.refresh()` reads the sandbox again, so its properties show what it is now.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.refresh()
console.log(box.state) // sleeping
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.refresh()
print(box.state)  # sleeping
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let view = sandbox.refresh().await?;
println!("{:?}", view.state); // Sleeping
```

To wait for a state, use [`box.waitUntil(state)`](lifecycle.md#wait-for-a-state). To change it,
see [Sleep and wake](lifecycle.md).

### Delete a sandbox

`box.delete()` deletes the sandbox, its data and its snapshots.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const { existed } = await box.delete()
console.log(existed) // true
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

result = box.delete()
print(result['existed'])  # True
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let existed = sandbox.delete().await?;
println!("{existed}"); // true
```

Returns whether it existed, so deleting twice is safe. To keep a copy, take a
[snapshot and fork it](snapshots.md) before you delete; a snapshot goes with its sandbox.

## How it works

The first tier a healthy machine serves with your `require`d guarantees wins when you leave
`isolation` out. A create that names a tier or a guarantee gets it or fails with `no_room` naming
what is missing; nothing falls back to a weaker tier. [Isolation tiers](../concepts/isolation.md)
compares them.

A create refused only for room is kept and starts when a machine has room; the error's
`details.sandbox` names it, so you can wait for it or delete it.

## Next steps

- [Commands](commands.md): run something in it.
- [Files](files.md): put your code in it.
- [Sleep and wake](lifecycle.md): sleep it when nothing needs it.
- [Sandboxes concept](../concepts/sandboxes.md): what a sandbox keeps and what it shares.
