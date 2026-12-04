<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# JavaScript interpreter image

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

An image with Node 24.22.1 and the IJavascript kernel for the Hermitbox code interpreter, with
Chart.js charts.

```sh
# Build the image.
docker build -t alpine:hermitbox-node-interpreter templates/node-interpreter

# Register it as a template and warm it.
hermitbox template create node-interpreter --image alpine:hermitbox-node-interpreter
```

Released image: `ghcr.io/hermitbox/hermitbox-node-interpreter:<version>`. See
[interpreter usage and maintenance limits](../../docs/guides/code-interpreter.md).

## Contents

The official Node 24.22.1 slim bookworm image is digest-pinned and preserves its MIT and bundled
dependency notices plus Debian copyright files under `/usr/share/doc`. `npm ci` installs the
integrity-pinned IJavascript 5.2.1 (BSD-3-Clause) dependency graph, preserving upstream
LICENSE/NOTICE files.

The final AGPL-3.0-only launcher routes only jmp's legacy ZeroMQ import to ZeroMQ.js 6.8.0's
official v5 compatibility API, and its legacy `uuid/v4` import to current uuid's `v4`;
IJavascript/jp-kernel supplies the whole Jupyter server. It never
invokes the Jupyter CLI.

Charts use Chart.js 4.6.1 (MIT) and napi-rs/canvas 1.1.0 (MIT; bundled Skia and Chromium
BSD-3-Clause notices). A documented Node VM `breakOnSigint` preload gives NEL a non-destructive
interrupt; no Jupyter message implementation is added.

An optional `proxy_ca` build secret enables verified package downloads in a proxy environment
without retaining that CA in the image.

## Licences

The [Node review summary](../../docs/licences/node-interpreter.json) and
[base-package review summary](../../docs/licences/interpreter-base.json) record the review scope.
Full versions and notices remain in the image packages.

ZeroMQ.js is MIT AND MPL-2.0: its unmodified corresponding source, including native libzmq
notices and source retrieval/build instructions, is freely available in
[the exact npm package](https://registry.npmjs.org/zeromq/-/zeromq-6.8.0.tgz) and
[upstream](https://github.com/zeromq/zeromq.js/tree/v6.8.0), under
[MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/).

The image also ships the upstream canvas/Chromium and Skia licence texts in
`/opt/hermitbox/notices`. The [native canvas dependency review summary](../../docs/licences/node-canvas.json)
summarizes its Rust build-graph review; complete notices remain with the image.

The Rust agent's option-ext source/licence availability is described in the
[Python image notices](../python-interpreter/README.md). Hermitbox copies no copyleft source.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../LICENSE.md).
