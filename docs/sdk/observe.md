---
title: Logs and metrics
description: Read a sandbox's logs and events, follow its CPU and memory, and ask why it slept, woke or was refused.
---

# Logs and metrics

Read what a sandbox printed, what happened to it, and what it is using. None of these calls wakes a
sleeping sandbox, so you can look at one without starting it.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>', { wake: false })

for await (const record of box.logs({ tail: 20 })) {
  if ('line' in record) console.log(record.line)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>', wake=False)

for record in box.logs(tail=20):
    if 'line' in record:
        print(record['line'])
```

```rust
use futures_util::StreamExt; // futures-util in your Cargo.toml
use hermitbox::{Hermitbox, LogRecord, LogsOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox_with("<sandbox-id>", false).await?;

let mut logs = sandbox.logs(LogsOptions::new().tail(20)).await?;
while let Some(record) = logs.next().await {
    if let LogRecord::Line { line, .. } = record? {
        println!("{line}");
    }
}
```

| Method | What it does |
| --- | --- |
| [`box.logs(options)`](#read-its-logs) | The output of its entrypoint and the processes it started |
| [`box.events(options)`](#read-its-events) | What happened to it: created, slept, woke, changed |
| [`box.why()`](#ask-why) | Why it slept, woke or moved, and where its network went |
| [`box.metrics(options)`](#read-its-metrics) | Its latest CPU, memory, disk and network sample, or a history |
| [`box.top(options)`](#follow-its-metrics) | A stream of samples as they arrive |

## Logs and events

### Read its logs

`box.logs(options)` yields each line the sandbox's processes wrote, with the process, its stream
and a timestamp. It reads a sandbox that isn't running from its stored log.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

await box.spawn('npm run dev')
for await (const record of box.logs({ follow: true })) {
  if ('line' in record) console.log(record.process, record.stream, record.line)
  else console.warn('some lines were dropped:', record.reason)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

box.spawn('npm run dev')
for record in box.logs(follow=True):
    if 'line' in record:
        print(record['process'], record['stream'], record['line'])
    else:
        print('some lines were dropped:', record['reason'])
```

```rust
use futures_util::StreamExt; // futures-util in your Cargo.toml
use hermitbox::{Hermitbox, LogRecord, LogsOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

sandbox.spawn("npm run dev").await?;
let mut logs = sandbox.logs(LogsOptions::new().follow(true)).await?;
while let Some(record) = logs.next().await {
    match record? {
        LogRecord::Line { process, stream, line, .. } => {
            println!("{process} {stream:?} {line}")
        }
        LogRecord::Gap { reason, .. } => eprintln!("some lines were dropped: {reason}"),
    }
}
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `tail` | number | all | Starts this many lines from the end |
| `since` | timestamp | none | Skips lines written before this time |
| `follow` | boolean | `false` | Keeps the stream open for new lines |

A record without a `line` marks a gap: the log was cut short there, and `reason` says why. For the
output of one process you started, use its own [`process.logs()`](commands.md).

### Read its events

`box.events(options)` yields what happened to the sandbox, oldest first. Each event has an `id`,
the time `at`, a `kind` such as `sandbox.created`, `sandbox.woken` or `sandbox.idle_slept`, and
its `data`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>')

for await (const event of box.events({ since: '2026-12-01T00:00:00Z' })) {
  if (event.kind === 'sandbox.woken') console.log(event.at, event.data)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')

for event in box.events('2026-12-01T00:00:00Z'):
    if event['kind'] == 'sandbox.woken':
        print(event['at'], event['data'])
```

```rust
use futures_util::StreamExt; // futures-util in your Cargo.toml
use hermitbox::{EventsOptions, Hermitbox, SandboxEvent};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?;

let options = EventsOptions::new().since("2026-12-01T00:00:00Z");
let mut events = sandbox.events(options).await?;
while let Some(event) = events.next().await {
    if let SandboxEvent::Woken(woken) = event? {
        println!("{woken:?}");
    }
}
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `since` | timestamp | none | Skips events before this time |
| `follow` | boolean | `false` | Keeps the stream open for new events |

A `sandbox.woken` event's `data` has `source` (`request` for an API call, `edge` for a connection),
`tier` (`resumed` from memory, `booted` from its files, or `restored` from rest) and `durationMs`.

### Ask why

`box.why()` explains the sandbox's recent changes in plain sentences: that a request put it to
sleep, that its idle timer did, that a connection woke it, or that no machine could take it and
why. It also lists the hosts its network reached or was denied, where the install records them.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>', { wake: false })

const { decisions, network } = await box.why()
for (const decision of decisions) console.log(decision.at, decision.message)
for (const host of network.destinations) console.log(host.host, host.outcome)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>', wake=False)

why = box.why()
for decision in why['decisions']:
    print(decision['at'], decision['message'])
for host in why['network']['destinations']:
    print(host['host'], host['outcome'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox_with("<sandbox-id>", false).await?;

let why = sandbox.why().await?;
for decision in &why.decisions {
    println!("{} {}", decision.at, decision.message);
}
for host in &why.network.destinations {
    println!("{} {:?}", host.host, host.outcome);
}
```

Each decision has `at`, a `reason` code such as `idle_timeout` or `edge_request`, a `message`, and
for a refused placement the `refusals` it met. `network.coverage` is `unavailable` where the
install doesn't record destinations, and `truncated` is `true` when the list was cut short.

## Metrics

### Read its metrics

`box.metrics()` returns the latest sample the sandbox's machine reported: CPU cores in use, memory,
the working set, PIDs, disk used and network bytes, with their limits. A counter the machine can't
read is `null`. Pass `since` for the history from that time, up to 2000 one-minute samples.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const { metrics } = await box.metrics()
console.log(metrics?.cpuCores, metrics?.memoryBytes, metrics?.memoryLimitBytes)

const { samples } = await box.metrics({ since: '2026-12-09T00:00:00Z' })
console.log(samples.length)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

metrics = box.metrics()['metrics'] or {}
print(metrics.get('cpuCores'), metrics.get('memoryBytes'), metrics.get('memoryLimitBytes'))

samples = box.metrics(since='2026-12-09T00:00:00Z')['samples']
print(len(samples))
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

if let Some(metrics) = sandbox.metrics().await?.metrics {
    println!("{:?} {:?}", metrics.cpu_cores, metrics.memory_bytes);
}

let history = sandbox.metrics_since("2026-12-09T00:00:00Z").await?;
println!("{}", history.samples.len());
```

In Rust, `metrics()` takes no options and `metrics_since(timestamp)` returns the history.

### Follow its metrics

`box.top(options)` yields samples as the machine reports them, like `top` for the sandbox. With
`since` it starts with the history from that time. Pass `follow: false` to stop after the history.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

for await (const sample of box.top()) {
  console.log(sample.at, sample.metrics?.cpuCores)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

for sample in box.top():
    print(sample['at'], (sample['metrics'] or {}).get('cpuCores'))
```

```rust
use futures_util::StreamExt; // futures-util in your Cargo.toml
use hermitbox::{Hermitbox, TopOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let mut samples = sandbox.top(TopOptions::new()).await?;
while let Some(sample) = samples.next().await {
    let sample = sample?;
    println!("{:?} {:?}", sample.at, sample.metrics.and_then(|m| m.cpu_cores));
}
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `since` | timestamp | none | Starts with the history from this time |
| `follow` | boolean | `true` | Keeps the stream open for new samples |

History lasts as long as the sandbox does.

## Next steps

- [Sleep and wake](lifecycle.md): the changes these events record.
- [Commands](commands.md): logs and readiness checks for one process.
- [Public API](../reference/api.md#lifecycle-and-metrics): the same data over HTTP.
