<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/header-light.png" width="100%">
  </picture>
</p>

# TypeScript SDK

<p>
  <a href="https://github.com/hermitbox/hermitbox#readme">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Give your agent, or your own code, a computer of its own. From TypeScript or Node.js, create a
sandbox on a Linux machine you own, run commands in it, move files in and out, then put it to
sleep, snapshot it or fork it.

## Install

```sh
npm install hermitbox
```

The SDK talks to a Hermitbox install. On the machine where you installed Hermitbox,
`new Hermitbox()` connects by itself; anywhere else, set `HERMITBOX_API_URL` and
`HERMITBOX_API_KEY`. Hermitbox installs on Linux (x86_64 or aarch64) with one command, as your own
user: `curl -fsSL https://hbx.sh | sh`.

## Quickstart

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()
console.log((await box.run('echo hello')).stdout.trim())
await box.delete()
```

## What you get

- Sandboxes on your own Linux machines, with no hosted service in between.
- Sleep keeps state. It stops a sandbox's compute and keeps its files, and the next command wakes
  it. A suspended wake measured 27.56 ms at p50 in our
  [budget checks](../../docs/reference/tiers.md#paired-budget-checks).
- Five isolation tiers, from `process` to `vm`, a Firecracker VM with its own kernel. Name one and
  you get it, or a refusal that says what is missing.
- Tools for your agent's framework from `hermitbox/ai`, so a model can work in the sandbox
  ([AI integrations](#ai-integrations)).

## Snapshot and fork

Save a sandbox's files, fork an independent copy, and change the fork without touching the
original:

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

try {
  await box.write('state.txt', 'v1')
  const snapshot = await box.snapshot()
  const fork = await snapshot.fork()

  try {
    await fork.write('state.txt', 'v2')
    console.log(await box.read('state.txt'), await fork.read('state.txt')) // v1 v2
  } finally {
    await fork.delete()
  }
} finally {
  await box.delete()
}
```

## Reference

Every method on the client and its handles. These rules hold across all of them.

Durations are positive seconds or `s`, `m`, `h`, `d` strings. String commands use `sh -c`, and
argv bypasses the shell. Commands run in persistent storage unless `cwd` overrides it.

Paths are relative to persistent storage (`/data`). Binary data streams through the agent while the
sandbox runs and through the node while it is stopped. File operations need no shell tools.

Each call carries one generated idempotency key, and no mutation retries automatically. Output
capture and observation queues are bounded: overflow is explicit, and the result stays available.

A missing exit is an unknown outcome, and a disconnect does not end the process. `HermitboxError`
keeps the status, code and details. Credentials never enter serialized views.

| Method                                      | Behavior                                                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `hb.sandbox(options \| id)`                 | Create with env, labels, name, workdir, user, autoDelete, egress, metadata or repo; name-only looks up; lookup wakes unless wake:false. |
| `hb.sandboxes(filters)`                     | Filter project handles by name, labels and state.                                                                                       |
| `hb.project()`                              | Project usage and limits.                                                                                                               |
| `hb.run(image, command, options)`           | Create, run and delete in a finally block.                                                                                              |
| `box.run(command, options)`                 | Start immediately; return a native promise of the bounded result.                                                                       |
| `box.stream(command, options)`              | Start immediately; iterate live {stream, data} chunks once.                                                                             |
| `stream.lines()`                            | Iterate complete stdout/stderr lines.                                                                                                   |
| `stream.result()`                           | Await the same command result without starting it again.                                                                                |
| `box.spawn(command, options)`               | Start a process; stdin accepts one-shot string or bytes.                                                                                |
| `box.start()`                               | Start sandbox compute.                                                                                                                  |
| `box.stop()`                                | Stop compute; retain data.                                                                                                              |
| `box.sleep()`                               | Suspend or stop while retaining data.                                                                                                   |
| `box.wake()`                                | Resume or recreate compute.                                                                                                             |
| `box.rest()`                                | Archive data and release compute.                                                                                                       |
| `box.refresh()`                             | Refresh the view and invalidate its cached capability.                                                                                  |
| `box.delete()`                              | Delete sandbox and owned data.                                                                                                          |
| `box.read(path)`                            | Read UTF-8 persistent data.                                                                                                             |
| `box.readBytes(path)`                       | Read persistent bytes.                                                                                                                  |
| `box.readStream(path)`                      | Read a byte stream without collecting the file.                                                                                         |
| `box.write(path, data)`                     | Write strings, bytes, streams or async iterables.                                                                                       |
| `box.snapshot()`                            | Create a snapshot handle.                                                                                                               |
| `box.snapshots()`                           | List snapshot handles.                                                                                                                  |
| `snapshot.fork(options)`                    | Create a sandbox from the snapshot.                                                                                                     |
| `snapshot.delete()`                         | Delete the snapshot.                                                                                                                    |
| `box.endpoints()`                           | List assigned application endpoints.                                                                                                    |
| `box.events(options)`                       | Iterate lifecycle records with since and follow.                                                                                        |
| `box.logs(options, signal)`                 | Read or follow log history, without waking a sleeping sandbox; abort with signal.                                                       |
| `box.terminal(options)`                     | Open a PTY with optional rows and cols.                                                                                                 |
| `box.mcpUrl()`                              | Scoped sandbox-local MCP URL.                                                                                                           |
| `box.expose(port)`                          | Publish a spare port and return its URL.                                                                                                |
| `box.unexpose(port)`                        | Release an exposed spare.                                                                                                               |
| `box.network(mode)`                         | Replace compute with internet or none policy.                                                                                           |
| `box.toJSON()`                              | Serialize the public sandbox view.                                                                                                      |
| `process.wait()`                            | Wait for its terminal status.                                                                                                           |
| `process.events()`                          | Read agent output/exit frames.                                                                                                          |
| `process.stream()`                          | Read decoded stdout/stderr chunks.                                                                                                      |
| `process.lines()`                           | Read complete lines.                                                                                                                    |
| `process.stdin.write(data)`                 | Send string or bytes.                                                                                                                   |
| `process.stdin.close()`                     | Close input.                                                                                                                            |
| `process.signal(signal)`                    | Signal the process.                                                                                                                     |
| `process.kill()`                            | Kill the process.                                                                                                                       |
| `process.resize(cols, rows)`                | Resize its PTY.                                                                                                                         |
| `terminal.stdin.write(data)`                | Send terminal input.                                                                                                                    |
| `terminal.resize(cols, rows)`               | Resize the terminal.                                                                                                                    |
| `terminal.signal(signal)`                   | Signal the terminal process.                                                                                                            |
| `terminal.events()`                         | Read terminal frames.                                                                                                                   |
| `terminal.stream()`                         | Read terminal output.                                                                                                                   |
| `terminal.close()`                          | Close the terminal.                                                                                                                     |
| `files.read(path)`                          | Read UTF-8 text.                                                                                                                        |
| `files.readBytes(path)`                     | Read bytes.                                                                                                                             |
| `files.readStream(path)`                    | Stream bytes.                                                                                                                           |
| `files.write(path, data)`                   | Write persistent data.                                                                                                                  |
| `files.list(path)`                          | List directory entries.                                                                                                                 |
| `files.stat(path)`                          | Read file metadata.                                                                                                                     |
| `files.mkdir(path)`                         | Create directories.                                                                                                                     |
| `files.move(from, to)`                      | Move a persistent entry.                                                                                                                |
| `files.delete(path)`                        | Delete a persistent entry.                                                                                                              |
| `files.watch(path)`                         | Ready frame, then bounded changes.                                                                                                      |
| `files.url(path, method)`                   | Grant one file operation for at most one minute.                                                                                        |
| `files.upload(local, remote, options)`      | Stream caller disk to the sandbox with onProgress.                                                                                      |
| `files.download(remote, local, options)`    | Stream to caller disk with onProgress.                                                                                                  |
| `box.processes()`                           | List retained process handles.                                                                                                          |
| `box.killAll()`                             | Signal all running processes once.                                                                                                      |
| `process.waitForPort(port, options)`        | Await owned TCP or HTTP readiness; timeout and early exit differ.                                                                       |
| `process.waitForLog(pattern, timeout)`      | Await a bounded regular expression match in either stream.                                                                              |
| `process.waitForExit(timeout)`              | Await exit with a deadline.                                                                                                             |
| `process.logs()`                            | Read retained process stdout/stderr chunks.                                                                                             |
| `box.shell(options)`                        | Open a persistent shell with cwd and env.                                                                                               |
| `shell.run(command, options)`               | Run serially with exact separate streams and exit code.                                                                                 |
| `shell.close()`                             | Close and terminate that session.                                                                                                       |
| `files.exists(path)`                        | Test existence without following links.                                                                                                 |
| `files.find(glob)`                          | Find relative paths within the agent search budget.                                                                                     |
| `files.grep(pattern, options)`              | Return path, line and matching text; paths scope the search.                                                                            |
| `files.replace(pattern, text, options)`     | Replace literal text at regex matches; preserve modes.                                                                                  |
| `files.chmod(path, mode)`                   | Set ordinary permission bits.                                                                                                           |
| `files.uploadDir(local, remote, options)`   | Stream a bounded tar; preserve files and empty directories.                                                                             |
| `files.downloadDir(remote, local, options)` | Extract a bounded tar; refuse links and traversal.                                                                                      |
| `box.sync(local, remote)`                   | Upsert changed content by SHA-256; never delete.                                                                                        |
| `box.git.clone(url, options)`               | Clone public/HTTPS credentials with path, branch and depth.                                                                             |
| `box.git.status()`                          | Parsed clean flag and entries, plus raw result.                                                                                         |
| `box.git.diff(options)`                     | Parsed patch, optionally staged, plus raw result.                                                                                       |
| `box.git.branch(name?)`                     | List or create branches, plus raw result.                                                                                               |
| `box.git.checkout(ref, options)`            | Checkout or create a branch, plus raw result.                                                                                           |
| `box.git.add(paths)`                        | Stage paths without shell interpolation.                                                                                                |
| `box.git.commit(message, options)`          | Commit with optional author; return hash and raw result.                                                                                |
| `box.git.push(options)`                     | Push with an optional one-call token helper.                                                                                            |
| `box.git.pull()`                            | Fast-forward pull, plus raw result.                                                                                                     |
| `box.git.log(options)`                      | Parsed commit records with limit, plus raw result.                                                                                      |
| `box.keepAlive(duration)`                   | Extend access and touch activity within project ceilings.                                                                               |
| `box.setTtl(duration)`                      | Set TTL from now within the project ceiling.                                                                                            |
| `box.setIdle(duration)`                     | Set the idle timeout within the project ceiling.                                                                                        |
| `box.metrics(options)`                      | Latest node sample, or retained minute series with since.                                                                               |
| `box.waitUntil(state, timeout)`             | Poll the public state until reached or timed out.                                                                                       |
| `hb.template(options)`                      | Build copy/run/ready on a node and publish a snapshot version.                                                                          |
| `template.rebuild()`                        | Build a new immutable version from the same local context.                                                                              |
| `hb.templates()`                            | List project template versions.                                                                                                         |
| `hb.webhook(options)`                       | Register lifecycle delivery and show its secret once.                                                                                   |
| `hb.webhooks()`                             | List registrations without secrets.                                                                                                     |
| `webhook.delete()`                          | Delete this registration.                                                                                                               |
| `webhook.deadletters()`                     | Inspect exhausted deliveries.                                                                                                           |

`Sandbox` exposes `id`, `state`, `isolation`, `units` and `files`. Result and option types are
exported with `Hermitbox`, `Sandbox`, `Snapshot`, `Process`, `Terminal`, `Files` and `HermitboxError`.
See [agent security](../../docs/reference/sandbox-agent.md) and [tiers](../../docs/reference/tiers.md).

Git works in `repo` by default, and a clone changes that handle's path. Tokens go through a
one-call credential helper, never a credential file. A public clone needs permitted internet access
and Git in the image or userland; the wasm tier stages its Git package on demand.

Git clone, push and pull default to five minutes, and other Git operations use the normal command
budget. Every method accepts a timeout override. Background maintenance and every Git trace
destination stay off during helper calls.

Wasm clones keep metadata in persistent guest storage and checkout files in data, and both survive
stop and snapshots.

Shells use serialized pipes with independent stdout and stderr markers. Search and tar budgets and
link refusals are in [agent security](../../docs/reference/sandbox-agent.md).

Container hostname egress needs the host firewall feature its node advertises. Process sandboxes
take it where their node announces kernel network policy ([bpf](../../docs/reference/bpf.md)), and wasm refuses
it, naming the tier. Webhook signatures and retry limits are in [the API reference](../../docs/reference/api.md).

## AI integrations

Each adapter turns one sandbox into tools a model can call: read, write, list and search its files,
and, where you allow them, run the commands you list and open preview ports. With the sandbox root in
scope, the tools can also snapshot, fork an owned snapshot, sleep and wake the bound sandbox.
Read-only access and subdirectory scopes leave these whole-sandbox actions out.

### Vercel AI SDK

With the optional AI SDK and Zod peers installed, pass an existing sandbox to
`hermitboxTools(box)` from `hermitbox/ai`. Its file tools read, write, list and
search persistent data. For example, `hermitboxTools(box, { readOnly: true, cwd: 'src' })`
lets the model inspect files under `src`. Use `allow` to select individual tool names.
Large results identify the sandbox path and SDK method for the full contents.
[Runnable example](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-vercel/read-project.ts)

### OpenAI Agents SDK

Import `hermitboxTools` from `hermitbox/ai/openai` and pass its result to an Agent's
`tools`. It accepts the same sandbox, directory and access options as the Vercel adapter.
[Scripted runner example](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-openai/read-project.ts)

### Anthropic Messages SDK

Pass the result of `hermitboxTools(box, options)` from `hermitbox/ai/anthropic` to
`client.beta.messages.toolRunner`. The runner sends the selected sandbox tools
with the message and returns their results on its next turn.
[Messages runner example](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-anthropic/read-project.ts)

### LangChain and LangGraph

Pass `hermitboxTools(box, options)` from `hermitbox/ai/langchain` to a LangChain
agent's `tools` or a LangGraph tool node.
[Graph-backed agent example](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-langchain/read-project.ts)

### Claude Agent SDK

Pass the tools from `hermitbox/ai/claude` to
`createSdkMcpServer`. Limit the session to that server and its selected tools.
[Claude project reader](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-claude/read-project.ts)

### Mastra

Mastra accepts the tool record from `hermitbox/ai/mastra` in its Agent.
[Mastra project reader](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-mastra/read-project.ts)

### LlamaIndex

LlamaIndex workflows accept the function tools from `hermitbox/ai/llamaindex`.
[LlamaIndex project reader](https://github.com/hermitbox/hermitbox/blob/main/examples/ai-llamaindex/read-project.ts)

### Commands and ports

`hermitboxTools(box, { commands: [['npm', 'test']], ports: [3000] })` lets the model run
that exact argument vector and open the selected preview port. The run tool waits for the exit
status, and a background start returns a process ID for the output tool.

Results include a truncation flag and a pointer to the SDK stream when output exceeds the model's
budget. Vercel streams preliminary chunks, and Mastra and LangGraph pass the chunks to the active
stream writer. Read-only and subdirectory catalogs omit task and preview tools.

### Coding agents

`hermitbox/coding-agents` installs any agent `hermitbox create` lists into a sandbox you already
have, on that sandbox's tier: `installCodingAgent(box, 'claude')` returns the launcher, and
`codingAgentTask('claude', prompt)` the command and environment that give Claude Code or Codex one
task to finish without a terminal. Run it with `box.stream(task.command, { env: { ...task.env,
ANTHROPIC_API_KEY } })`, so the key reaches only that run.

### Rivet sandbox provider

Rivet's sandbox provider is a separate entry point, `hermitbox/provider`:
`hermitboxProvider()` reads `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`; `hermitboxPortAddress(id, port)` returns
an edge preview. See [the integration guide](../../docs/integrations/rivet.md) and
[the runnable example](https://github.com/hermitbox/hermitbox/blob/main/examples/rivet-provider.ts), including the current OpenOrange
registration and required-guarantee boundaries.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/divider-dark.png">
    <img alt="" src="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](https://github.com/hermitbox/hermitbox#readme), sandboxes on Linux hosts you own. [Apache-2.0](https://github.com/hermitbox/hermitbox/blob/main/LICENSES/Apache-2.0.txt).
