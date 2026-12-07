# An agent with its own Linux

An AI agent on Workers AI with a Linux machine of its own, in a Durable Object.

A Cloudflare Agent (the [agents SDK](https://developers.cloudflare.com/agents/))
on Workers AI, with a real Linux machine inside the same Durable Object. The
agent drives it through tools. When the agent stops using it, the Linux sleeps
into the object's SQLite and the object can leave memory. The next tool call
wakes it where it was: the same files, the same memory, the same running
processes.

## The idea in plain words

An agent that can run commands needs a machine. A machine that is always on
costs money even when the agent is idle, which is most of the time. Durable
Objects already sleep: Cloudflare evicts an idle object and keeps its
database. This example puts the agent's machine in that database too, so the
machine sleeps when the agent does.

| The piece | Where it lives |
| --- | --- |
| The agent | `src/agent.ts`: an `Agent` from the agents SDK. A visitor's message goes to Workers AI with the tools below; the answer, each tool call and its result stream back over the page's WebSocket. |
| The Linux | `src/linux/`: [unkernel](https://github.com/pithings/unkernel), Linux built for WebAssembly with an aarch64 emulator for programs, in the same object. Its disk is 4 KiB rows in the object's SQLite (`disk.ts`); sleep is a snapshot of its memory in the same database (`snapshot.ts`). `linux.ts` is the one class the agent uses, and it knows nothing about the agent. |
| The tools | `src/tools.ts`: the Hermitbox SDK's sandbox tools, with the same names, descriptions and input shapes (`sandbox_run`, `sandbox_read`, `sandbox_write`, `sandbox_snapshot`, `sandbox_sleep`, `sandbox_wake`), and output bounded as the SDK bounds it. A tool called while the Linux sleeps wakes it first. |
| Sleep | 5 seconds after the agent's last tool call, or on `sandbox_sleep`, the Linux's memory goes into SQLite and its kernel stops. Nothing is left running, so the object can be evicted. |
| Wake | The next tool call reads the snapshot back and resumes the kernel. A process started with `&` before the sleep is still running after it. |
| The page | `public/`: a first visit shows what you get and the Hermitbox code for the same, and makes nothing until **get my agent** is clicked ([the showcase](https://github.com/hermitbox/hermitbox/blob/main/docs/showcases/get-your-own-agent.md) rebuilds it in your own account). Then a console that prints a systemd-style line for each step it sees finish (the Turnstile check, the agent made, the Linux booted, every sleep and wake, each answer) with the time the page measured: a Worker's clock stands still while it computes, so it can't time itself. |

Try asking it to start a counter in the background, wait until the status
line says the Linux is asleep, then ask whether the counter is still going.

## Forks

`POST /api/agents/<id>/fork` makes a new agent from one: it gets the
conversation, the turns already used, the page's log, and a copy of the Linux
from one instant (its disk rows and its memory, so its files and running
processes), and then each goes on by itself (`src/fork.ts`). The parent is left
asleep at that instant, as after a snapshot. `DELETE /api/agents/<id>` deletes an
agent and its Linux now rather than at its deadline.

A fork's first wake can fail, and a machine can stop answering mid-answer:
both happen when other machines are awake in the same isolate (see what is
rough, below). Before each tool call the agent wakes the machine within 20
seconds (`wakeMs`) and asks it for one `true` within 10 (`wakeCheckMs`); a
machine that doesn't answer, or whose command never opens its session, is
stopped unsaved and the answer ends with an error event saying the Linux
stopped answering. Send the message again to retry from its last sleep, or
delete the agent. A fork whose parent's Linux stopped answering is refused
the same way, within 20 seconds: `POST …/fork` answers 503 with that error and
makes nothing. Running forks' work one after another, each fork asleep before
the next wakes, makes it rarer.

## Isolation

This machine's isolation is WebAssembly's inside a V8 isolate, which the
`Linux` class calls `wasm-linux`. A request for stronger isolation is
refused, naming what it needs, rather than given something weaker:

```sh
curl -s https://<your worker>/api/agents -H 'content-type: application/json' \
  -d '{"isolation":"vm"}'
# {"error":"isolation \"vm\" needs a Hermitbox node with KVM (/dev/kvm) for a microVM; ..."}
```

`gvisor`, `container` and `process` are refused the same way. Those run on a
Hermitbox node.

## Limits

Each agent's Linux has 48 MB of memory, 128 MB of disk, one CPU and no
network. An agent answers 20 messages, with at most 8 model calls each, and
is deleted a day after its last use (opening it or sending it a message), and
at its maximum age however often it is used, with everything it stored. A fork
is counted as a new agent with its own deadlines, keeps the turns its parent had
used, and an agent forks at most 3 times. Making one needs a Turnstile check,
and one Durable Object (`src/gate.ts`) caps how many agents the demo makes in
an hour, how many one address may make, how many are alive at once, overall
and from one address, and how many model calls and tokens the whole demo spends
in a day (`src/limits.ts`). The maximum age and the two counts of live agents
come from the Worker's secrets `AGENT_MAX_AGE_DAYS`, `AGENT_LIVE_AGENTS` and
`AGENT_ADDRESS_AGENTS`, with small defaults without them; a click the gate
refuses says which limit it met. One
answer stops taking steps once it has spent its share of tokens, each model
call writes at most 1024 tokens, and the conversation the model is given back
is kept within 48 KB, oldest turns dropped first.

What is rough:

- The demo's agents are Durable Objects of one class, and Cloudflare may run
  several in one isolate, sharing its 128 MB. Two awake machines, or one
  awake while another wakes, can go over it, and the isolate is reset: the
  agent's next call boots or restores its Linux again. So a Linux sleeps 5
  seconds after the agent's last tool call. Even so, in 6 of 8 measured runs
  of one agent forked three times, one fork's first wake got stuck, so the
  demo has no page that runs forks for you. A fork of an awake agent sleeps
  its Linux first, but not within 5 seconds of a wake from its snapshot: it
  waits that out. With the guest at 48 MB, 12 of 14 forks made right after an
  answer worked; the other 2 were refused after 20 s, naming why, when the
  guest's sleep waited behind a command still running.

- Sometimes the guest stops being run: it reports running, but a command never
  gets its session and the object spends almost no CPU. Before each tool call
  the agent asks the Linux for one `true`. One that gives no answer is stopped
  unsaved and woken once more from its last sleep, with a line on the page,
  and a second failure ends the answer. A command killed at its time limit on
  a Linux that still answers goes back to the model as too long, not as a
  stuck machine. Each model call has 60 s and each answer 180 s, and an
  answer cut off when the isolate was reset is ended when the agent starts
  again, so the page can send again. Measured on 20 fresh agents, each one
  answer, a fork and one answer in the fork: first answers took 17 s at the
  median and 39 s at the 90th percentile. 2 of 20 needed the retry (63 s and
  103 s), 2 of the 40 answers never ended, and 3 of 20 forks were refused.
- No JIT: Workers don't compile WebAssembly at run time, so guest programs
  run on unkernel's interpreter. A shell is quick; CPU-heavy programs are slow.
- No network in the guest.
- Changes outside `/data` live in the guest's memory: they survive sleep (they
  are in the snapshot) but not a reboot.
- The model is small and sometimes calls a tool with the wrong shape; the
  error goes back to it and it usually tries again.

## Run it yourself

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid
plan (Durable Objects with SQLite, and Workers AI). From this directory:

```sh
bun install
cp .dev.vars.example .dev.vars   # Turnstile's test keys, which always pass
bunx wrangler dev                # http://localhost:8787; Workers AI runs on your account
bun run check                    # types and tests
```

To deploy it to your account:

1. Make a Turnstile widget for your hostname in the Cloudflare dashboard and
   put its site key in `wrangler.toml` (`TURNSTILE_SITE_KEY`).
2. `bunx wrangler deploy`
3. `bunx wrangler secret put TURNSTILE_SECRET` with the widget's secret key.

Or hand it to your agent:

```text
Read https://github.com/hermitbox/hermitbox/tree/main/examples/agent and explain how a
Cloudflare Agent keeps its own Linux in its Durable Object there, then deploy it to my own
Cloudflare account following its README.
```

## Files

- `src/worker.ts`: the page, making agents, and passing each page's WebSocket to its agent.
- `src/agent.ts`: the Agent: the model, its tools, the Linux's idle sleep, and its side of a fork.
- `src/fork.ts`: forking an agent with its Linux.
- `src/tools.ts`: the SDK's sandbox tools on this Linux.
- `src/linux/linux.ts`: the Linux machine, its sleep and wake, and the isolation check.
- `src/linux/disk.ts`: the SQLite block device.
- `src/linux/snapshot.ts`: storing a snapshot in SQLite rows.
- `src/linux/guest.ts`: Hermitbox's prompt and the host name, laid over unkernel's base system.
- `src/gate.ts`: the caps on agents and model calls.
- `src/limits.ts`: every limit in one place.
- `public/`: the page.

unkernel is `MIT AND GPL-2.0-only`: its SDK is MIT, its Linux kernel GPL-2.0.
This example runs a build from [hermitbox/unkernel](https://github.com/hermitbox/unkernel),
a fork of unkernel 0.3.0-261202-b033dc7 with one change to its JavaScript: in
Workers, an idle kernel's short waits use timers alone, never
`Atomics.waitAsync`, whose rare wake-up there left the kernel stopped. The
kernel is unmodified. The package is the fork's release `v0.3.0-261202-b033dc7.hermitbox.1`, and its
source, the kernel's included, is in that repository at the release's commit.
