<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Python SDK

<p>
  <a href="https://github.com/hermitbox/hermitbox#readme">Hermitbox</a> ·
  <a href="https://github.com/hermitbox/hermitbox/blob/main/docs/README.md">Docs</a>
</p>

## Install

On Python 3.12 or later:

```sh
pip install https://github.com/hermitbox/hermitbox/releases/download/v0.2.0/hermitbox-0.2.0-py3-none-any.whl
```

Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` to the values the installer printed.

## Quickstart

```python
import os

from hermitbox import Hermitbox

# Connect with the URL and key the installer printed.
with Hermitbox(
    url=os.environ['HERMITBOX_API_URL'],
    key=os.environ['HERMITBOX_API_KEY'],
) as hb:
    # Create a container sandbox that sleeps after ten idle minutes.
    box = hb.sandbox(image='node:22', idle='10m')

    try:
        # Write a file and run it.
        box.write('hello.js', 'console.log("hello")')
        result = box.run('node /data/hello.js')

        # Stop if the command failed.
        if result.code != 0:
            raise RuntimeError(result.stderr)
        print(result.stdout)  # hello
    finally:
        # Delete it, even when something failed.
        box.delete()
```

On a host whose default tier is `process` or `wasm`, leave out `image`.

## Reference

Durations are positive seconds or `s`, `m`, `h`, `d` strings. String commands use `sh -c`;
argv bypasses the shell. Commands default to persistent storage; `cwd` overrides it.
Paths are relative to persistent storage (`/data`). Binary data streams through the agent while
running and through the node while stopped. No shell tools are required for file operations.
Commands receive one generated idempotency key per call; no mutation retries automatically.
Output capture and observation queues are bounded. Overflow is explicit; the result remains
available. A missing exit is an unknown outcome. Disconnect does not terminate the process.
`HermitboxError` preserves status, code and details. Credentials never enter serialized views.

Use `async with Hermitbox(url=..., key=...) as hermitbox` for asynchronous handles with the same names.
Await I/O methods and `run`; use `async for` on streams. `stream.result()` is awaited.
Sync `run` returns `RunResult` immediately after completion; it needs no `wait()` call.
Python result fields use snake_case (`timed_out`, `stdout_truncated`, `duration_ms`).
Create/process identity uses `key=`, options use keyword arguments, and `timeout=` accepts durations.

| Method | Behavior |
| --- | --- |
| `hermitbox.sandbox(options \| id)` | Create with env, labels, name, workdir, user, autoDelete, egress, metadata or repo; name-only looks up; lookup wakes unless wake:false. |
| `hermitbox.sandboxes(filters)` | Filter project handles by name, labels and state. |
| `hermitbox.project()` | Project usage and limits. |
| `hermitbox.run(image, command, options)` | Create, run and delete in a finally block. |
| `box.run(command, options)` | Start now; return the result (a native asyncio Task on the async handle). |
| `box.stream(command, options)` | Start now; iterate live chunks once, synchronously or asynchronously. |
| `stream.lines()` | Iterate complete stdout/stderr lines. |
| `stream.result()` | Await the same command result without starting it again. |
| `box.spawn(command, options)` | Start a process; stdin accepts one-shot string or bytes. |
| `box.start()` | Start sandbox compute. |
| `box.stop()` | Stop compute; retain data. |
| `box.sleep()` | Suspend or stop while retaining data. |
| `box.wake()` | Resume or recreate compute. |
| `box.rest()` | Archive data and release compute. |
| `box.refresh()` | Refresh the view and invalidate its cached capability. |
| `box.delete()` | Delete sandbox and owned data. |
| `box.read(path)` | Read UTF-8 persistent data. |
| `box.read_bytes(path)` | Read persistent bytes. |
| `box.read_stream(path)` | Read a byte stream without collecting the file. |
| `box.write(path, data)` | Write strings, bytes, streams or async iterables. |
| `box.snapshot()` | Create a snapshot handle. |
| `box.snapshots()` | List snapshot handles. |
| `snapshot.fork(options)` | Create a sandbox from the snapshot. |
| `snapshot.delete()` | Delete the snapshot. |
| `box.endpoints()` | List assigned application endpoints. |
| `box.events(options)` | Iterate lifecycle records with since and follow. |
| `box.logs(**options)` | Read or follow agent logs. |
| `box.terminal(options)` | Open a PTY with optional rows and cols. |
| `box.mcp_url()` | Scoped sandbox-local MCP URL. |
| `box.expose(port)` | Publish a spare port and return its URL. |
| `box.unexpose(port)` | Release an exposed spare. |
| `box.network(mode)` | Replace compute with internet or none policy. |
| `process.wait()` | Wait for its terminal status. |
| `process.events()` | Read agent output/exit frames. |
| `process.stream()` | Read decoded stdout/stderr chunks. |
| `process.lines()` | Read complete lines. |
| `process.stdin.write(data)` | Send string or bytes. |
| `process.stdin.close()` | Close input. |
| `process.signal(signal)` | Signal the process. |
| `process.kill()` | Kill the process. |
| `process.resize(cols, rows)` | Resize its PTY. |
| `terminal.stdin.write(data)` | Send terminal input. |
| `terminal.resize(cols, rows)` | Resize the terminal. |
| `terminal.signal(signal)` | Signal the terminal process. |
| `terminal.events()` | Read terminal frames. |
| `terminal.stream()` | Read terminal output. |
| `terminal.close()` | Close the terminal. |
| `files.read(path)` | Read UTF-8 text. |
| `files.read_bytes(path)` | Read bytes. |
| `files.read_stream(path)` | Stream bytes. |
| `files.write(path, data)` | Write persistent data. |
| `files.list(path)` | List directory entries. |
| `files.stat(path)` | Read file metadata. |
| `files.mkdir(path)` | Create directories. |
| `files.move(from, to)` | Move a persistent entry. |
| `files.delete(path)` | Delete a persistent entry. |
| `files.watch(path)` | Ready frame, then bounded changes. |
| `files.url(path, method)` | Grant one file operation for at most one minute. |
| `files.upload(local, remote, options)` | Stream caller disk to the sandbox with onProgress. |
| `files.download(remote, local, options)` | Stream to caller disk with onProgress. |
| `box.processes()` | List retained process handles. |
| `box.kill_all()` | Signal all running processes once. |
| `process.wait_for_port(port, options)` | Await owned TCP or HTTP readiness; timeout and early exit differ. |
| `process.wait_for_log(pattern, timeout)` | Await a bounded regular expression match in either stream. |
| `process.wait_for_exit(timeout)` | Await exit with a deadline. |
| `process.logs()` | Read retained process stdout/stderr chunks. |
| `box.shell(options)` | Open a persistent shell with cwd and env. |
| `shell.run(command, options)` | Run serially with exact separate streams and exit code. |
| `shell.close()` | Close and terminate that session. |
| `files.exists(path)` | Test existence without following links. |
| `files.find(glob)` | Find relative paths within the agent search budget. |
| `files.grep(pattern, options)` | Return path, line and matching text; paths scope the search. |
| `files.replace(pattern, text, options)` | Replace literal text at regex matches; preserve modes. |
| `files.chmod(path, mode)` | Set ordinary permission bits. |
| `files.upload_dir(local, remote, options)` | Stream a bounded tar; preserve files and empty directories. |
| `files.download_dir(remote, local, options)` | Extract a bounded tar; refuse links and traversal. |
| `box.sync(local, remote)` | Upsert changed content by SHA-256; never delete. |
| `box.git.clone(url, options)` | Clone public/HTTPS credentials with path, branch and depth. |
| `box.git.status()` | Parsed clean flag and entries, plus raw result. |
| `box.git.diff(options)` | Parsed patch, optionally staged, plus raw result. |
| `box.git.branch(name?)` | List or create branches, plus raw result. |
| `box.git.checkout(ref, options)` | Checkout or create a branch, plus raw result. |
| `box.git.add(paths)` | Stage paths without shell interpolation. |
| `box.git.commit(message, options)` | Commit with optional author; return hash and raw result. |
| `box.git.push(options)` | Push with an optional one-call token helper. |
| `box.git.pull()` | Fast-forward pull, plus raw result. |
| `box.git.log(options)` | Parsed commit records with limit, plus raw result. |
| `box.keep_alive(duration)` | Extend access and touch activity within project ceilings. |
| `box.set_ttl(duration)` | Set TTL from now within the project ceiling. |
| `box.set_idle(duration)` | Set the idle timeout within the project ceiling. |
| `box.metrics(options)` | Latest node sample, or retained minute series with since. |
| `box.wait_until(state, timeout)` | Poll the public state until reached or timed out. |
| `hermitbox.template(options)` | Build copy/run/ready on a node with from_, publish a snapshot version. |
| `template.rebuild()` | Build a new immutable version from the same local context. |
| `hermitbox.templates()` | List project template versions. |
| `hermitbox.webhook(options)` | Register lifecycle delivery and show its secret once. |
| `hermitbox.webhooks()` | List registrations without secrets. |
| `webhook.delete()` | Delete this registration. |
| `webhook.deadletters()` | Inspect exhausted deliveries. |

Handles expose `id`, `state`, `isolation`, `units` and `files`. Option and result models are
exported alongside the seven handle/error classes. Models come from the committed OpenAPI;
`python sdk/python/generate.py check` checks generation with the pinned generator lock.
See [agent security](../../docs/agent.md) and [tiers](../../docs/tiers.md).

Git defaults to `repo`; clone changes that handle’s path. Tokens use a one-call credential helper, never a credential file. Public clone requires permitted internet and Git in the image/userland (the wasm Git package is staged on demand).
Shells use serialized pipes with independent stdout/stderr markers. Search/tar budgets and link refusals are in [agent security](../../docs/agent.md).
Container hostname egress requires the advertised host firewall feature; process sandboxes take it where their node announces kernel network policy ([bpf](../../docs/bpf.md)), and wasm refuses it with the tier named. Webhook signatures and retry limits are in [the API reference](../../docs/api.md).
Git clone/push/pull default to five minutes; other Git operations use the normal command budget. Every method accepts a timeout override. Wasm clones keep metadata in persistent guest storage and checkout files in data; both survive stop and snapshots. Automatic background maintenance and all Git trace destinations are disabled during helper calls.


With the sandbox root in scope, the AI tools can also snapshot, fork an owned
snapshot, sleep and wake the bound sandbox. Read-only access and subdirectory
scopes omit these whole-sandbox actions.

### Anthropic Messages SDK

Install `hermitbox[ai-anthropic]` and pass an existing asynchronous sandbox
handle to `hermitbox_tools(box)` from `hermitbox.ai.anthropic`. The tools read,
write, list and search sandbox files. Set `read_only=True` or pass an `allow`
list of tool names to limit access, and `cwd="project"` to scope the paths.
[Messages runner example](../../examples/ai-anthropic/read_project.py)


### OpenAI Agents SDK

Install `hermitbox[ai-openai]` and pass the tools from
`hermitbox.ai.openai.hermitbox_tools(box)` to an Agent. The same directory
and tool selection options apply.
[Agents runner example](../../examples/ai-openai/read_project.py)


### Pydantic AI

Install `hermitbox[ai-pydantic]` and pass
`hermitbox.ai.pydantic.hermitbox_tools(box)` as an Agent's `tools`.
[Pydantic AI example](../../examples/ai-pydantic/read_project.py)


### LangChain and LangGraph

Install `hermitbox[ai-langchain]`. The LangChain structured tools returned by
`hermitbox.ai.langchain.hermitbox_tools(box)` run in LangGraph tool nodes and
LangChain agents. With `stream_mode="custom"`, project tasks emit bounded stdout
and stderr chunks as they arrive. The tool result includes the exit status.
[LangGraph-backed agent example](../../examples/ai-langchain/read_project.py)

Install `hermitbox[ai-llamaindex]` to pass the tools returned by
`hermitbox.ai.llamaindex.hermitbox_tools` to a LlamaIndex function agent.
[LlamaIndex example](../../examples/ai-llamaindex/read_project.py)

### CrewAI

Install `hermitbox[ai-crewai]` for CrewAI tools. Use the asynchronous agent
entry point with your AsyncSandbox.
[CrewAI example](../../examples/ai-crewai/read_project.py)

### Google ADK

Install `hermitbox[ai-adk]` for Google ADK tools. The ADK selects
websockets 15.0.1. The regular SDK also supports 17.4.
[ADK example](../../examples/ai-adk/read_project.py)

For project tasks, `hermitbox_tools(box, commands=[['npm', 'test']], ports=[3000])` lets the model run
that exact argument vector and open the selected preview port. The run tool waits for the exit
status. A background start returns a process ID for the output tool. Results include a truncation
flag and a pointer to the SDK stream when output exceeds the model's budget. Read-only and
subdirectory catalogs omit task and preview tools.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/divider-dark.png">
    <img alt="" src="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](https://github.com/hermitbox/hermitbox#readme), sandboxes on Linux hosts you own. [Apache-2.0](https://github.com/hermitbox/hermitbox/blob/main/LICENSES/Apache-2.0.txt).
