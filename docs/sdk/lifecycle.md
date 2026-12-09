---
title: Sleep and wake
description: Stop, start, sleep, wake and archive a sandbox from code, wait for a state, and set when it sleeps or ends on its own.
---

# Sleep and wake

Put a sandbox to sleep when nothing needs it and wake it when something does, with its files and,
where its tier can, its running processes. Stop it for a clean start, archive it with `rest` to free
its machine, and set timers so it sleeps or ends on its own.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.sleep()
console.log(box.state) // sleeping

await box.wake()
console.log(box.state) // running
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.sleep()
print(box.state)  # sleeping

box.wake()
print(box.state)  # running
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let view = sandbox.sleep().await?;
println!("{:?}", view.state); // Sleeping

let view = sandbox.wake().await?;
println!("{:?}", view.state); // Running
```

| Method | What it does |
| --- | --- |
| [`box.sleep()`](#sleep-and-wake-it) | Frees its CPU, keeping its files and, where it can, its memory |
| [`box.wake()`](#sleep-and-wake-it) | Runs it again from where it slept or rested |
| [`box.stop()`](#stop-and-start-it) | Ends its processes and keeps its files |
| [`box.start()`](#stop-and-start-it) | Boots it again from its files |
| [`box.rest()`](#archive-it) | Moves its data to the object store and frees its machine |
| [`box.waitUntil(state)`](#wait-for-a-state) | Waits until it reaches a state |
| [`box.setIdle(duration)`](#set-when-it-sleeps-or-ends) | Sleeps it after this long with no activity |
| [`box.setTtl(duration)`](#set-when-it-sleeps-or-ends) | Ends it this long from now |
| [`box.keepAlive(duration)`](#set-when-it-sleeps-or-ends) | Makes sure it lasts at least this long from now |

Each method returns once the sandbox has reached its new state. TypeScript and Python update `box`
and return it; Rust returns the sandbox's record.

## Change its state

### Sleep and wake it

`box.sleep()` frees the sandbox's CPU. Where its tier can keep memory it is suspended, and its
processes carry on when it wakes; elsewhere it stops, keeping its files. `box.wake()` runs it again.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

await box.spawn('npm run dev')
await box.sleep()
await box.wake() // the dev server is still running where memory sleep is supported
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

box.spawn('npm run dev')
box.sleep()
box.wake()  # the dev server is still running where memory sleep is supported
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

sandbox.spawn("npm run dev").await?;
sandbox.sleep().await?;
sandbox.wake().await?; // the dev server is still running where memory sleep is supported
```

You rarely need to call `wake`. An SDK command, a connection to one of its ports, or a lookup
with `hb.sandbox('<sandbox-id>')` wakes a sleeping or resting sandbox on its own. Pass
`wake: false` to the lookup to read the sandbox without waking it.

### Stop and start it

`box.stop()` ends every process, with a stop signal and then a kill after a grace period, and keeps
its files on its machine. `box.start()` boots it again from those files and runs its entrypoint
from the beginning.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.stop()
await box.start()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.stop()
box.start()
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox.stop().await?;
sandbox.start().await?;
```

Use it for a clean start with the same files. To create a sandbox stopped, pass `start: false`.

### Archive it

`box.rest()` takes a snapshot of the sandbox, uploads it to the object store, and then frees its
machine. It keeps its ID, and `box.wake()` restores it on any machine with room.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.rest()
console.log(box.state) // resting
await box.wake()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.rest()
print(box.state)  # resting
box.wake()
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox.rest().await?;
sandbox.wake().await?;
```

If the upload doesn't complete, the local data stays and `rest` fails with `not_stopped`. A wake
from rest downloads the data first, so it takes longer than a wake from sleep; the sandbox is
`restoring` meanwhile, and it can land on a different machine from the one it left.

### Wait for a state

`box.waitUntil(state, timeout)` reads the sandbox's state until it is the one you name, then
returns it. It waits 30 seconds unless you pass a `timeout`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const box = await hb.sandbox({ start: false })
await box.start()
await box.waitUntil('running', '2m')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

box = hb.sandbox(start=False)
box.start()
box.wait_until('running', '2m')
```

```rust
use hermitbox::{Hermitbox, SandboxOptions, SandboxState};

let hb = Hermitbox::new()?;

let sandbox = hb
    .create_sandbox(SandboxOptions::new().start(false))
    .await?;
sandbox.start().await?;
sandbox
    .wait_until(SandboxState::Running, Some("2m".into()))
    .await?;
```

| Error code | When |
| --- | --- |
| `wait_timeout` | The timeout passed before it reached the state |
| `sandbox_failed` | It reached `failed`; its [events](observe.md#read-its-events) say why |

## Timers

### Set when it sleeps or ends

`box.setIdle(duration)` sleeps the sandbox once it has had no activity for that long.
`box.setTtl(duration)` ends it that long from now. `box.keepAlive(duration)` pushes an existing
end to at least that long from now, and never brings it closer; on a sandbox with no TTL it only
counts as activity.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.setIdle('10m')
await box.setTtl('8h')
await box.keepAlive('1h')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.set_idle('10m')
box.set_ttl('8h')
box.keep_alive('1h')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox.set_idle("10m").await?;
sandbox.set_ttl("8h").await?;
sandbox.keep_alive("1h").await?;
```

Each call also counts as activity. Idle time counts from the last activity, and never while a
session such as a terminal is open.

When the TTL passes, access ends at once (410) and its data is deleted. A duration over your
project's `maxTtl` or `maxIdle` is refused with `limit_exceeded`. You can set
the same timers when you create the sandbox: `idle`, `ttl`, and `autoDelete` to delete it when it
goes idle instead of sleeping it.

## How it works

A sandbox reports one of these in `box.state`:

| State | Means |
| --- | --- |
| `creating` | Hermitbox recorded the request and is placing it |
| `starting` | It is booting or resuming |
| `running` | Commands and connections reach it |
| `sleeping` | Suspended, or stopped by a sleep, on its machine |
| `stopped` | No compute; its files are on its machine |
| `resting` | No compute and no machine; its data is in the object store |
| `restoring` | A wake is downloading and restoring that data |
| `failed` | The last change didn't complete |

Which tiers keep memory through sleep, and what each verb frees, is in
[Lifecycle](../concepts/lifecycle.md).

## Next steps

- [Snapshots and forks](snapshots.md): save a sandbox and start copies of it.
- [Logs and metrics](observe.md): see when and why it slept or woke.
- [Lifecycle concept](../concepts/lifecycle.md): what each verb keeps and frees, tier by tier.
