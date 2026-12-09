---
title: Snapshots and forks
description: Save a sandbox's files at one point, start independent copies from that point, and list and delete its snapshots.
---

# Snapshots and forks

Save a sandbox's files with a snapshot, then fork new sandboxes from it. Use it to set something up
once and start many sandboxes in that state, or to try a change on a copy.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

await box.run('npm install')
const snapshot = await box.snapshot()

const copy = await snapshot.fork()
await copy.run('npm test')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

box.run('npm install')
snapshot = box.snapshot()

copy = snapshot.fork()
copy.run('npm test')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

sandbox.run("npm install").await?;
let snapshot = sandbox.snapshot().await?;

let copy = snapshot.fork().await?;
copy.run("npm test").await?;
```

| Method | What it does |
| --- | --- |
| [`box.snapshot()`](#take-a-snapshot) | Saves the sandbox's files and returns the snapshot |
| [`box.snapshots()`](#list-and-delete-snapshots) | Lists the sandbox's snapshots |
| [`snapshot.fork(options)`](#fork-a-snapshot) | Starts a new sandbox from the snapshot |
| [`snapshot.delete()`](#list-and-delete-snapshots) | Deletes the snapshot |

## Snapshots

### Take a snapshot

`box.snapshot()` copies the sandbox's files and returns a snapshot with its `id`. A running sandbox
is stopped for the copy and started again, so its processes restart. Start long-running servers
again after the snapshot, or take it before you start them.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.write('config.json', '{"ready": true}')
const snapshot = await box.snapshot()
console.log(snapshot.id)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.write('config.json', '{"ready": true}')
snapshot = box.snapshot()
print(snapshot.id)
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox.write("config.json", "{\"ready\": true}").await?;
let snapshot = sandbox.snapshot().await?;
println!("{}", snapshot.id());
```

A snapshot holds files, not memory. A `vm` sandbox asleep with its memory is the exception: it is
copied asleep, and a fork on the same machine wakes with its processes running.

### List and delete snapshots

`box.snapshots()` lists the sandbox's snapshots. `snapshot.delete()` deletes one and says whether it
existed, so deleting twice is safe.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>')

for (const snapshot of await box.snapshots()) {
  const { existed } = await snapshot.delete()
  console.log(snapshot.id, existed)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')

for snapshot in box.snapshots():
    result = snapshot.delete()
    print(snapshot.id, result['existed'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?;

for snapshot in sandbox.snapshots().await? {
    let existed = snapshot.delete().await?;
    println!("{} {existed}", snapshot.id());
}
```

A snapshot that a template version uses can't be deleted. Deleting a sandbox deletes its snapshots
too, so fork what you want to keep first.

## Forks

### Fork a snapshot

`snapshot.fork(options)` starts a new sandbox from the snapshot. It gets its own ID and key, runs on
the snapshot's tier, and changes to one never reach the other. It takes the same options as
[creating a sandbox](sandboxes.md), except `image`, `snapshot` and `template`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()
const snapshot = await box.snapshot()

const copies = await Promise.all(
  ['a', 'b', 'c'].map((name) =>
    snapshot.fork({ name: `try-${name}`, env: { VARIANT: name } }),
  ),
)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()
snapshot = box.snapshot()

copies = [
    snapshot.fork(name=f'try-{name}', env={'VARIANT': name})
    for name in ['a', 'b', 'c']
]
```

```rust
use std::collections::BTreeMap;

use hermitbox::{Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;
let snapshot = sandbox.snapshot().await?;

let mut copies = Vec::new();
for name in ["a", "b", "c"] {
    let env = BTreeMap::from([("VARIANT".to_string(), name.to_string())]);
    let options = SandboxOptions::new()
        .name(format!("try-{name}"))
        .env(env);
    copies.push(snapshot.fork_with(options).await?);
}
```

In Rust, `fork()` takes no options and `fork_with(options)` takes them.

A fork of a template's sandbox comes back with its preview ready, like the template's own sandbox,
unless you pass `start: false`. If the preview doesn't become ready, the fork fails with the
preview's error code, or `template_not_ready`, and the error carries the new sandbox's ID.

You can also create a sandbox from a snapshot ID with `hb.sandbox({ snapshot: '<snapshot-id>' })`.

## Next steps

- [Sleep and wake](lifecycle.md): keep one sandbox's state without a copy.
- [Templates](../concepts/templates.md): start every sandbox of a project from the same snapshot.
- [Lifecycle concept](../concepts/lifecycle.md): what a snapshot keeps on each tier.
