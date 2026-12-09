---
title: Commands
description: Run commands in a sandbox and read their output, start processes that keep running, wait until they're ready, and keep a shell or a terminal open.
---

# Commands

Run a command and get its output, watch the output as it comes, or start a process that keeps
running while you do other work. A shell keeps its folder and variables between commands, and a
terminal gives you a real TTY.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const result = await box.run('npm test')
console.log(result.code, result.stdout)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

result = box.run('npm test')
print(result.code, result.stdout)
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let result = sandbox.run("npm test").await?;
println!("{:?} {}", result.code, result.stdout);
```

| Method | What it does |
| --- | --- |
| [`box.run(command)`](#run-a-command) | Runs a command and returns its output and exit code |
| [`box.stream(command)`](#stream-its-output) | Runs a command and gives you its output as it comes |
| [`box.spawn(command)`](#start-a-process) | Starts a process and returns at once |
| [`process.waitForPort(port)`](#wait-until-it-is-ready) | Waits until the process listens on a port |
| [`process.expose(port)`](ports.md#give-a-server-a-url) | Waits until it listens on a port, then gives the port a URL |
| [`process.waitForLog(pattern)`](#wait-until-it-is-ready) | Waits until its output matches a pattern |
| [`process.waitForExit()`](#wait-until-it-is-ready) | Waits for it to exit, with a deadline |
| [`process.stdin.write(data)`](#write-to-its-input) | Sends input to it |
| [`process.lines()`](#read-its-output) | Reads its output line by line |
| [`process.wait()`](#wait-for-it-to-finish) | Waits for it to exit |
| [`process.signal(name)`](#signal-or-stop-it) | Sends it a signal, or `kill()` to stop it |
| [`box.processes()`](#list-processes) | Lists the processes the sandbox keeps |
| [`box.killAll()`](#stop-every-process) | Stops every process it runs |
| [`box.shell()`](#keep-state-between-commands) | Opens a shell that keeps its folder and variables |
| [`box.terminal()`](#open-a-terminal) | Opens an interactive terminal |

## Run and stream

### Run a command

`box.run(command, options)` runs a command, waits for it to exit and returns what it printed and
its exit code. A string runs with `sh -c`; an array runs that program directly.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const result = await box.run(['node', '--version'], {
  cwd: 'app',
  env: { NODE_ENV: 'test' },
  timeout: '2m',
})
if (result.code !== 0) console.error(result.stderr)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

result = box.run(
    ['node', '--version'],
    cwd='app',
    env={'NODE_ENV': 'test'},
    timeout='2m',
)
if result.code != 0:
    print(result.stderr)
```

```rust
use hermitbox::{Hermitbox, RunOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let result = sandbox
    .run_with(
        ["node", "--version"],
        RunOptions::new()
            .cwd("app")
            .env_var("NODE_ENV", "test")
            .timeout(120),
    )
    .await?;
if result.code != Some(0) {
    eprintln!("{}", result.stderr);
}
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `timeout` | duration | 30 seconds | Stops the command after this long |
| `env` | object of strings | `{}` | Environment variables for this command |
| `cwd` | string | the sandbox's `workdir` | The folder it starts in, relative to the data directory |
| `stdin` | string or bytes | none | Input it reads, sent once and then closed |
| `idempotencyKey` | string | a new one per call | The same key twice runs the command once (`key=` in Python) |

It returns a result:

| Field | Type | What it is |
| --- | --- | --- |
| `stdout`, `stderr` | string | What it printed, up to 1 MiB each |
| `code` | number or null | Its exit code; null when a signal ended it |
| `timedOut` | boolean | It ran past `timeout` and was stopped |
| `killed` | boolean | A signal ended it |
| `durationMs` | number | How long it ran |
| `stdoutTruncated`, `stderrTruncated` | boolean | It printed more than 1 MiB, and the rest was dropped |

Python and Rust name the fields in snake case (`timed_out`, `duration_ms`). A command that fails
still returns its result; `run` throws only when the command couldn't run or its outcome is unknown
(`exec_interrupted`). A `timeout` longer than your project allows is refused with
`invalid_request`; `box.execLimitSeconds()` returns the limit.

### Stream its output

`box.stream(command, options)` starts a command and gives you its output in pieces as it prints
them, then the same result `run` returns. It takes the same options as `run`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const build = box.stream('npm run build')
for await (const line of build.lines()) console.log(line)
const result = await build.result()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

build = box.stream('npm run build')
for line in build.lines():
    print(line)
result = build.result()
```

```rust
use hermitbox::Hermitbox;
use futures_util::StreamExt; // futures-util in your Cargo.toml

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let mut build = sandbox.stream("npm run build");
let mut lines = build.lines()?;
while let Some(line) = lines.next().await {
    println!("{}", line?);
}
let result = build.result().await?;
```

Iterate the stream itself to get each piece as `{ stream, data }`, where `stream` is `stdout` or
`stderr`. A stream has one reader: iterate it or its `lines()`, once. `result()` works either way.

| Error code | When |
| --- | --- |
| `stream_overflow` | Your loop fell more than 1 MiB behind the command. `result()` still returns its output |
| `line_too_long` | One line went past 1 MiB without a newline; iterate the pieces instead |

## Background processes

### Start a process

`box.spawn(command, options)` starts a command and returns its process as soon as it has started.
Use it for servers, watchers and anything you check on later.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const server = await box.spawn('npm run dev', {
  env: { PORT: '3000' },
})
console.log(server.id, server.pid)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

server = box.spawn('npm run dev', env={'PORT': '3000'})
print(server.id, server.pid)
```

```rust
use hermitbox::{Hermitbox, StartOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let server = sandbox
    .spawn_with(
        "npm run dev",
        StartOptions::new().env_var("PORT", "3000"),
    )
    .await?;
println!("{} {}", server.id(), server.pid());
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `cwd` | string | the sandbox's `workdir` | The folder it starts in |
| `env` | object of strings | `{}` | Environment variables for this process |
| `stdin` | `true`, string or bytes | none | `true` keeps its input open for [`stdin.write`](#write-to-its-input); text or bytes are sent once and closed |
| `pty` | boolean | `false` | Runs it in a pseudo-terminal, for programs that need a TTY |
| `cols`, `rows` | number | 80 × 24 | The terminal's size when `pty` is on |
| `timeout` | duration | your project's limit, or none | Stops it after this long |
| `idempotencyKey` | string | a new one per call | The same key twice starts it once (`key=` in Python) |

A process keeps running when your program disconnects. A sandbox keeps up to 256 of them; the next
is refused with `process_capacity`. Input that fails partway is `stdin_failed`, with the process's
ID in `details` so you can decide whether to stop it.

### Wait until it is ready

`process.waitForPort(port, options)` returns once the process listens on the port.
`waitForLog(pattern)` returns once its output matches a regular expression, and `waitForExit()`
once it exits, with its result. To give the port a URL once it answers, call
[`process.expose(port, options)`](ports.md#give-a-server-a-url) instead: it waits the same way.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const server = await box.spawn('npm run dev')
await server.waitForPort(3000, {
  mode: 'http',
  path: '/health',
  timeout: '1m',
})
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

server = box.spawn('npm run dev')
server.wait_for_port(
    3000,
    mode='http',
    path='/health',
    timeout='1m',
)
```

```rust
use hermitbox::{Hermitbox, PortWaitMode, PortWaitOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let server = sandbox.spawn("npm run dev").await?;
server
    .wait_for_port(
        3000,
        PortWaitOptions::new()
            .mode(PortWaitMode::Http)
            .path("/health")
            .timeout(60),
    )
    .await?;
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `mode` | `'tcp'` or `'http'` | `'tcp'` | `tcp` waits for a connection; `http` waits for a response |
| `path` | string | `/` | The path `http` requests |
| `status` | number | 200 | The status `http` waits for (an `http::StatusCode` in Rust) |
| `timeout` | duration | 30 seconds | How long to wait |

`waitForLog(pattern, timeout)` and `waitForExit(timeout)` take only a timeout, also 30 seconds by
default. In TypeScript a `RegExp` pattern can't carry flags; write them inline, as in `(?i)ready`.

| Error code | When |
| --- | --- |
| `wait_timeout` | The timeout passed first |
| `process_exited` | The process exited before it was ready |

### Write to its input

Start the process with `stdin: true`, then write to it with `process.stdin.write(data)` and close
it with `process.stdin.close()`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const cat = await box.spawn('cat > notes.txt', { stdin: true })
await cat.stdin.write('first line\n')
await cat.stdin.close()
await cat.wait()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

cat = box.spawn('cat > notes.txt', stdin=True)
cat.stdin.write('first line\n')
cat.stdin.close()
cat.wait()
```

```rust
use hermitbox::{Hermitbox, StartOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let cat = sandbox
    .spawn_with("cat > notes.txt", StartOptions::new().stdin(true))
    .await?;
cat.stdin().write("first line\n").await?;
cat.stdin().close().await?;
cat.wait().await?;
```

### Read its output

`process.lines()` reads its output line by line, from the start, and ends when it exits.
`process.stream()` gives the same output in pieces, as `{ stream, data }`, and `logs()` is the same
as `stream()`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const tests = await box.spawn('npm test -- --watch')
for await (const line of tests.lines()) {
  if (line.includes('FAIL')) console.log(line)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

tests = box.spawn('npm test -- --watch')
for line in tests.lines():
    if 'FAIL' in line:
        print(line)
```

```rust
use hermitbox::Hermitbox;
use futures_util::StreamExt;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let tests = sandbox.spawn("npm test -- --watch").await?;
let mut lines = tests.lines().await?;
while let Some(line) = lines.next().await {
    let line = line?;
    if line.contains("FAIL") {
        println!("{line}");
    }
}
```

A late reader gets the last 1 MiB of output first, then what comes next.

### Wait for it to finish

`process.wait()` returns once the process exits, with its `code`, `timedOut`, `killed`,
`durationMs` and whether its output was truncated. It has no deadline; use
[`waitForExit(timeout)`](#wait-until-it-is-ready) for one.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const job = await box.spawn('make all')
const { code } = await job.wait()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

job = box.spawn('make all')
code = job.wait().code
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let job = sandbox.spawn("make all").await?;
let code = job.wait().await?.code;
```

### Signal or stop it

`process.signal(name)` sends a signal, such as `'TERM'` or `'INT'`, to the process and everything
it started. `process.kill()` sends `KILL`. `process.resize(cols, rows)` resizes a process started
with `pty: true`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const server = await box.spawn('npm run dev')
await server.signal('TERM')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

server = box.spawn('npm run dev')
server.signal('TERM')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let server = sandbox.spawn("npm run dev").await?;
server.signal("TERM").await?;
```

### List processes

`box.processes()` returns every process the sandbox keeps, running or finished, as the same
handles `spawn` returns.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

for (const process of await box.processes())
  console.log(process.id, process.pid, process.view.running)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

for process in box.processes():
    print(process.id, process.pid, process.view['running'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

for process in sandbox.processes().await? {
    println!("{} {} {}", process.id(), process.pid(), process.view().running);
}
```

### Stop every process

`box.killAll()` signals every running process once and returns their IDs. The sandbox keeps
running.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const { killed } = await box.killAll()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

killed = box.kill_all()['killed']
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let killed = sandbox.kill_all().await?;
```

## Shells and terminals

### Keep state between commands

`box.shell(options)` opens a shell that keeps its folder, variables and functions from one command
to the next. `shell.run(command, options)` runs one command at a time and returns the same result
as `run`, with stdout and stderr kept apart. `shell.close()` ends it.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const shell = await box.shell({ cwd: 'app' })
await shell.run('export STAGE=test && cd api')
const result = await shell.run('echo $STAGE $(pwd)')
await shell.close()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

shell = box.shell(cwd='app')
shell.run('export STAGE=test && cd api')
result = shell.run('echo $STAGE $(pwd)')
shell.close()
```

```rust
use hermitbox::{Hermitbox, ShellOptions};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let shell = sandbox.shell(ShellOptions::new().cwd("app")).await?;
shell.run("export STAGE=test && cd api").await?;
let result = shell.run("echo $STAGE $(pwd)").await?;
shell.close().await?;
```

`box.shell` takes `cwd` and `env`, and `shell.run` takes a `timeout`, 30 seconds by default. A
command that times out closes the shell. A sandbox has at most 32 shells open.

### Open a terminal

`box.terminal({ cols, rows })` opens an interactive shell on a pseudo-terminal over a WebSocket.
Write keystrokes with `terminal.stdin.write`, read with `terminal.stream()`, and resize, signal or
close it.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const terminal = await box.terminal({ cols: 120, rows: 40 })
terminal.stdin.write('ls -la\n')
for await (const { data } of terminal.stream()) {
  console.log(data)
  if (data.includes('$ ')) break
}
terminal.close()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

terminal = box.terminal(cols=120, rows=40)
terminal.stdin.write('ls -la\n')
for chunk in terminal.stream():
    print(chunk['data'])
    if '$ ' in chunk['data']:
        break
terminal.close()
```

```rust
use hermitbox::{Hermitbox, TerminalOptions};
use futures_util::StreamExt;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let terminal = sandbox
    .terminal(TerminalOptions::new().cols(120).rows(40))
    .await?;
terminal.stdin().write("ls -la\n").await?;
let mut output = terminal.stream().await?;
while let Some(chunk) = output.next().await {
    let chunk = chunk?;
    print!("{}", chunk.data);
    if chunk.data.contains("$ ") {
        break;
    }
}
terminal.close().await?;
```

| Method | What it does |
| --- | --- |
| `terminal.stdin.write(data)` | Sends keystrokes, as text or bytes |
| `terminal.stream()` | Reads its output |
| `terminal.resize(cols, rows)` | Resizes it |
| `terminal.signal(name)` | Signals what runs in it |
| `terminal.close()` | Closes it and hangs up its shell |

The shell belongs to its terminal, as on a real one: when the terminal closes, or the page or
program holding it goes away, the shell and what runs in its foreground get `SIGHUP`, and a shell
that ignores it is killed five seconds later. To keep a program running after the terminal
closes, start it with `nohup` or `setsid`, or with `box.spawn()`. To attach a terminal to a
process you started with `pty: true`, call `process.terminal()`; closing that one leaves the
process running.

## How it works

Commands run inside the sandbox and start in its `workdir`. Each call goes from your program
through the edge to an agent inside the sandbox. Processes belong to that agent, not to your
connection, so they keep running when you disconnect, and any program can find them again with
`box.processes()`. The one exception is the shell `box.terminal()` starts, which ends with its
terminal.

## Next steps

- [Files](files.md): read what a command wrote.
- [Sandboxes](sandboxes.md): create the sandbox your commands run in.
- [Ports and previews](ports.md): give a server you started a public URL.
- [Logs and metrics](observe.md): read the logs of every process in the sandbox.
- [Sleep and wake](lifecycle.md): what a sandbox keeps when it sleeps and wakes.
