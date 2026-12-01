---
agent: >-
  Make a Hermitbox template from my project, so new sandboxes start with it ready. Write a
  `hermitbox.template.ts` that calls `hb.template()` with a name, a base image, a copy of the
  project and its install command, as the page's first example does, or use a built-in starter from
  the built-in templates reference if one fits. Build it with `hermitbox template build -f
  hermitbox.template.ts`, then create a sandbox from the template and show me that the project is
  there.
---

# Templates from code

A template is a sandbox prepared once and saved, so every sandbox made from it starts ready.

```ts
// Copy the project in, install its dependencies, and save the result.
const template = await hb.template({
  name: 'my-api',
  from: 'node:22',
  copy: [['./', 'app']],
  run: ['cd /data/app && npm ci'],
})

// Each sandbox from it starts with the dependencies installed.
const box = await hb.sandbox({ template: 'my-api' })
```

`hb.template({ name, from, copy, run, env, user, require, workdir, ready, start, sparePorts })`
prepares a sandbox with the files and process APIs, snapshots it, and registers an immutable
version. `copy` stays local; only the build plan and the finished snapshot reach control.

A failed build cleans up its sandbox, and `template.rebuild()` creates the next version. The Python
sync and async clients accept the same fields. Each `run` and `ready` command has up to ten minutes,
and a failed one says how it ended.

`hermitbox template build -f hermitbox.template.ts` runs that builder from the CLI.
`hermitbox template create` supplies built-in plans for `python-interpreter`, `node-interpreter`,
`desktop`, `browser`, `tools` and `sandbox-agent`; `--image` selects an operator-built image.
Creating from a ready template clones its snapshot and never repeats the install. See
[Built-in templates](../reference/templates.md) for every runtime, tool and starter template
Hermitbox ships, and [interpreters](code-interpreter.md) or [native tools](browser-and-desktop.md)
for their dependencies, host prerequisites and limits.

## Built-in starters

Request any of Hermitbox's 54 built-in starters by name on a host serving containers. The first
request prepares a project snapshot on an eligible node and waits for its locked dependencies and
tests. The node's image policy must admit the pinned image. Concurrent requests share that
preparation. Each sandbox forks a copy from an eligible node in its requested region and starts its
own development server. The fleet also warms copies on other eligible nodes. To select a different
pinned image or build explicitly, use `hermitbox template create <name>`.

```ts
const box = await hb.sandbox({ template: 'nextjs' })
console.log(box.previewUrl)
```

Creation waits for the development server to answer before exposing its port. Edit `app/page.jsx`
to see hot reload at the returned URL. Python clients expose the same URL as `box.preview_url`. If
readiness fails, the error identifies the sandbox so you can inspect its logs or delete it.

The full catalog — web frameworks, JS/TS and Python backends, compiled languages, databases, vector
stores, notebooks, local AI, browser automation and desktop — is listed with ports, editable files
and build notes in [Built-in templates](../reference/templates.md#starter-projects).

## Databases and caches

Request `hb.sandbox({ template: 'nextjs', services: ['postgres'] })` to start the project with its own PostgreSQL database. Its application receives `DATABASE_URL`. Each fork owns the database files under `/data` and PostgreSQL listens on container loopback. The plain starter has a separate snapshot. Preparing the composed starter verifies the PostgreSQL archive for the project image’s architecture and C library before extracting it.

Choose `services: ['redis']` for a fork with its own loopback cache. Its application receives `REDIS_URL`. The server waits for that fork’s Redis process to answer before launching the application. Its append-only log lives in the fork’s persistent data directory.

The same field works with the catalog’s Node and Python projects, Alpine language projects, local model server and desktop. Each composed project warms its own snapshot. An explicit application entrypoint still starts after its service is ready.

Repositories imported on one of these pinned images can request the same service by template name or ID. The service uses the project’s published snapshot and start command. Publishing a new version warms a separate composed snapshot on first use. Keep the reserved service directory at `/data/.hermitbox/services` available for the installer.

## Start a Git repository

`hermitbox template from <repo>` prepares the current commit of an HTTPS repository or a local
Git checkout and starts a fork. It prints the commit, selected image, install and start commands,
port, sandbox ID and preview URL. A local import uses the committed files, and the build runs inside
a sandbox.

The importer recognizes:

- Node projects, through their npm scripts and lockfile.
- Python projects, through their `pyproject.toml` or `requirements.txt`; Django, FastAPI and Flask
  have starter commands.
- Go modules, Rack applications and PHP public document roots.
- Cargo binary projects, honoring a checked-in lockfile.
- Java projects, through their committed Maven wrapper or a standalone `Main.java`. A configured
  Spring Boot plugin and launcher select its development server.
- .NET projects, selecting a single executable or web project and binding ASP.NET Core to the
  requested port.

Supply `--start` for libraries and ambiguous entry points.

The importer reads development-container image and port settings and a Dockerfile's base,
exposed port and command. Use `--image <reference@sha256:digest>` for a custom built image.
Override individual guesses with `--port`, `--install`, `--start` and `--check`. Python commands
run in a virtual environment under `/data`.

The project needs an HTTP entry point and container service, and the node's image policy must admit
the selected image. Imports follow the project's resource defaults; use `--units` to request a
specific CPU and memory allocation.

## Coding agents

Run `hermitbox create codex` to open Codex in a sandbox. `hermitbox create --list` prints the agent
names.

Hermitbox tries VM, gVisor, container and process in that order, reports the tier that accepted the
sandbox, and installs the recipe in that sandbox. The sandbox needs outbound access to the package
registry on its first build. On the process tier Hermitbox fetches the checksum-pinned Node or
Python runtime into sandbox data.

When a private cache is available, the CLI saves the ID of a snapshot taken before the agent starts.
Later sessions on this machine can use it for the same endpoint, project and recipe. A concurrent
cold start can install its own copy.

Sign in at the agent's own prompt, or use `hermitbox create codex --env OPENAI_API_KEY` with the
variable already set in your environment. Hermitbox forwards its value directly to the interactive
process.

With forwarded keys, creation chooses gVisor, container or process so a VM memory snapshot cannot
retain a key. Pass fresh keys at creation, or sign in interactively inside the sandbox. Reattaching
a running process keeps its environment.

Agent sign-in files stay in the sandbox's data, and leaving the agent keeps the sandbox running
until its idle deadline:

- `hermitbox connect <sandbox-id>` wakes it and opens another agent session. A disconnected
  terminal can be reattached with the printed process ID.
- `hermitbox fork <sandbox-id>` forks a snapshot.
- `hermitbox sandbox stop <sandbox-id>` stops the sandbox.

Generic installations accept a pinned npm or pip package and its executable, such as
`hermitbox create npm:opencode-ai@1.19.6 --bin opencode`. An HTTPS release takes the URL of a Linux
executable, `--bin <name>` and `--sha256 <digest>` for the sandbox architecture.
