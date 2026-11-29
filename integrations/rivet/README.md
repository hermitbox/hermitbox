<!-- SPDX-License-Identifier: Apache-2.0 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Hermitbox for RivetKit

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Connect RivetKit actors and agentOS to Hermitbox sandboxes. This optional package depends on the
public SDK and pinned RivetKit 3.0.1; nothing in the daemon, control or edge imports it.

## Sandbox actor

`sandboxActor(hb)` keeps session notes and one sandbox id in actor state, with make, exec,
snapshot, fork, sleep, wake and delete actions. Its actual onSleep, onWake and onDestroy hooks
sleep, wake and delete that sandbox.

A lost create reply is retried with the actor's persisted key; exec requires a durable caller key.
A fork returns a separate sandbox for the caller to manage.

Actor state is ordinary persisted session memory: do not put credentials in notes or env. Make
refuses secret-bearing requests; use a server-owned template. Choose a sandbox TTL as a cleanup
backstop for an actor host that crashes before `onDestroy` runs.

Run the coding-agent example with `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` on the server:

```sh
bun integrations/rivet/example/main.ts
```

A client uses the actor like this:

```ts
import { createClient } from 'rivetkit/client'
import type { registry } from './example/main.ts'

// One actor per session.
const client = createClient<typeof registry>()
const agent = client.codingAgent.getOrCreate([sessionId])

// Make a sandbox that stays up.
await agent.make({
  image: 'alpine:3.22',
  entrypoint: ['sh', '-c', 'while :; do sleep 1; done'],
})

// Run a command in it. The command id makes a retry safe.
await agent.exec(
  { command: ['sh', '-c', 'echo hello > /data/hello'] },
  commandId,
)
```

`remember` keeps session notes, and `memory()` reads them back with the exec results, for a model
of your choice. The example needs no model credential.

`sleep()` puts both actor and sandbox to sleep; the next actor call invokes the wake hook.
Configure Rivet authentication before exposing the actor host to untrusted clients.

## agentOS and sandbox-agent

The `./agentos` export implements the published sandbox-agent SandboxProvider and agentOS's
AgentOsSandboxProvider. Supply `key` (stable per session), `image` (an explicitly allowed
sandbox-agent server image), and `agentPort`.

It uses the real SandboxAgent process client, including background processes and stdin, rather
than pretending buffered exec supports them. The upstream 0.5.5 Docker provider uses
`rivetdev/sandbox-agent:0.5.5-full`; the caller chooses this image and its host policy.

The agent port is private, uses --no-token, and must be reachable only from trusted actor hosts
on the private network. It is never published through the edge.

The native provider starts its server explicitly and uses upstream `pause`/`reconnect` (mapped to
Hermitbox `sleep`/`wake`) for lifecycle. Leave idle unset for background agent work: direct private
process traffic is outside the public API activity tracker.

Use agentOsProvider as the provider in agentOS's sandbox options; this supplies an external
sandbox/filesystem/process backend, not a replacement for agentOS's JavaScript VM runtime.

## Test

[Interface references](https://github.com/hermitbox/hermitbox/blob/main/integrations/interfaces.md)
pins the exact source interfaces and their limits. Unit checks run in the workspace;
`bun run integration:e2e` runs the example against Rivet's public self-hosted engine binary and a
real Hermitbox deployment.

## Model loop example

For the actual model/tool loop, run this while the server is running:

```sh
bun integrations/rivet/example/agent.ts "<task>"
```

Set `OPENAI_API_KEY` and `HERMITBOX_AGENT_MODEL` on that client process; `HERMITBOX_AGENT_SESSION`
reconnects to prior durable memory. `HERMITBOX_AGENT_IMAGE` defaults to alpine:3.22 and
`HERMITBOX_AGENT_MAX_STEPS` defaults to six. The official OpenAI SDK supplies the model API types.

The loop records the command/key before execution, stores tool results in actor memory, and
sleeps the actor/sandbox afterwards. An unknown exec outcome stops the loop: inspect the recorded
key before requesting another run.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [Apache-2.0](../../LICENSES/Apache-2.0.txt).
