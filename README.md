# hermitbox

Sandboxes on Linux hosts you own. [Capabilities and licence](docs/compare.md).

## On your own Linux machine

Install as an ordinary user on x86_64 or aarch64 Linux:

```sh
curl -fsSL https://github.com/hermitbox/hermitbox/releases/latest/download/install.sh | sh
```

On first start, hermitbox prints its API URL, key and capabilities. Try `~/.local/bin/hermitbox run -- echo hello`.
This preset needs neither root nor Docker. Process sandboxes share your UID, so run trusted work.
[Installation](docs/install.md) covers presets and fleets. [Operations](docs/operations.md) covers TLS, upgrades and recovery.

## On a server

Point the domain’s DNS A record at the server and allow inbound TCP 443. The installer starts
hermitbox and obtains a TLS certificate for its API. hermitbox renews it automatically.

```sh
curl -fsSL https://github.com/hermitbox/hermitbox/releases/latest/download/install.sh | sudo HERMITBOX_DOMAIN=sandboxes.example.com sh
```

## From TypeScript

Install `hermitbox-*.tgz` from the [release assets](https://github.com/hermitbox/hermitbox/releases/latest).
Export the URL and key the installer prints as `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

```ts
import { Hermitbox } from 'hermitbox'
const { HERMITBOX_API_URL: url, HERMITBOX_API_KEY: key } = process.env
if (!url || !key) throw new Error('Set HERMITBOX_API_URL and HERMITBOX_API_KEY')
const hermitbox = new Hermitbox({ url, key })
const box = await hermitbox.sandbox()
try {
  const result = await box.run(['echo', 'hello'])
  if (result.code !== 0) throw new Error(result.stderr)
  console.log(result.stdout.trimEnd())
} finally { await box.delete() }
```

The container example needs a supported Docker or Podman engine, or a server preset, whose
sandboxes are containers.

```ts
import { Hermitbox } from 'hermitbox'
const { HERMITBOX_API_URL: url, HERMITBOX_API_KEY: key } = process.env
if (!url || !key) throw new Error('Set HERMITBOX_API_URL and HERMITBOX_API_KEY')
const hermitbox = new Hermitbox({ url, key })
const alpine = await hermitbox.sandbox({ isolation: 'container', image: 'alpine:3.22' })
try { console.log((await alpine.run(['cat', '/etc/alpine-release'])).stdout.trimEnd()) }
finally { await alpine.delete() }
```

Process runs native commands. Wasm runs agentOS registry packages. Container and gVisor run images.
On x86_64 Linux with KVM, Firecracker VMs run amd64 images with their own kernel. Ordinary-user
VMs can sleep with memory after the start test passes. Root's isolated `hermitboxd-vm-worker.service`
sleeps VMs without memory and boots from the saved disk on wake. [VM requirements](docs/vm.md).

[TypeScript](sdk/typescript/README.md) · [Python](sdk/python/README.md) ·
[Documentation](docs/README.md) · [Architecture](docs/architecture.md) ·
[Tier comparison](docs/tiers.md) · [Contributing](CONTRIBUTING.md).
The [OpenAPI document](control/openapi/hermitbox.openapi.json) defines the HTTP API.

[AGPL-3.0-only](LICENSE.md); the SDKs, integrations, Action and stack templates are [Apache-2.0](LICENSES/Apache-2.0.txt) · [Protocol format history](docs/protocol.md#format-names).

Earlier releases, published as pryx and blocklyd, keep the licences they shipped under.
