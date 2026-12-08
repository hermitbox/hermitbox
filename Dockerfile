# SPDX-License-Identifier: AGPL-3.0-only
# One release image: control, edge, node, static agent and a versioned process userland.
# /hermitboxd and the protocol/deployment assets retain their paths for fleet image consumers.
# The default entrypoint chooses process isolation without an engine socket; --version and
# explicit node subcommands delegate to /hermitboxd. All build bases are reviewed digest pins, each a
# multi-platform index, so the same file builds the image natively on x86_64 and on aarch64.
# Normalize the workspace version to 0.0.0 before compiling third-party dependencies so a
# version-only release bump reuses the cached dependency layer verbatim; the real manifests
# return before the workspace crates compile, keeping --locked verified against Cargo.lock.
FROM mirror.gcr.io/library/rust:1.100.0-alpine3.24@sha256:8d0e82abfdf9a38071e07cabc5afba4ddbe077631a80e4e742a760c38beadc33 AS deps-manifests
WORKDIR /manifests
COPY Cargo.toml Cargo.lock ./
COPY agent/Cargo.toml agent/Cargo.toml
RUN awk ' \
      /^version = "/ { print "version = \"0.0.0\""; next } \
      /^hermitbox-agent = / { sub(/, version = "[^"]+"/, ""); print; next } \
      { print } \
    ' Cargo.toml > Cargo.toml.norm && mv Cargo.toml.norm Cargo.toml \
 && awk ' \
      /^name = "(hermitboxd|hermitbox-agent)"$/ { pkg = 1; print; next } \
      pkg && /^version = "/ { print "version = \"0.0.0\""; pkg = 0; next } \
      { pkg = 0; print } \
    ' Cargo.lock > Cargo.lock.norm && mv Cargo.lock.norm Cargo.lock

FROM mirror.gcr.io/library/rust:1.100.0-alpine3.24@sha256:8d0e82abfdf9a38071e07cabc5afba4ddbe077631a80e4e742a760c38beadc33 AS build
# Default to Cargo.toml's release profile (thin LTO, 1 codegen unit) so releases stay compact;
# non-release CI passes false / 16 to cut compile and link time.
ARG CARGO_PROFILE_RELEASE_LTO=thin
ARG CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
RUN apk add --no-cache musl-dev file
WORKDIR /src
# The dependencies compile in a layer of their own, from the normalized workspace manifests alone,
# so both source edits and version bumps reuse it from the build cache. Empty stand-ins take the
# place of every target the manifests name, with the same set of targets as the real build.
COPY --from=deps-manifests /manifests/Cargo.toml /manifests/Cargo.lock ./
COPY --from=deps-manifests /manifests/agent/Cargo.toml agent/Cargo.toml
RUN mkdir -p src agent/src tests/compat \
 && touch src/lib.rs agent/src/lib.rs tests/compat/formats.rs \
 && echo 'fn main() {}' > src/main.rs \
 && cp src/main.rs agent/src/main.rs \
 && cargo build --locked --release \
 && cargo clean --locked --release --package hermitboxd --package hermitbox-agent \
 && rm -r src agent/src tests
# Restore the real versioned manifests before compiling the workspace crates.
COPY Cargo.toml Cargo.lock ./
COPY agent/Cargo.toml agent/Cargo.toml
COPY src src
# The process tier's kernel programs, compiled from bpf/network.bpf.c and embedded by src/bpf/.
COPY bpf/network.bpf.o bpf/network.bpf.o
COPY agent agent
COPY templates/process-tools/compatibility.json templates/process-tools/compatibility.json
COPY templates/process-tools/browser/protocol.json templates/process-tools/browser/protocol.json
COPY templates/process-tools/desktop/protocol.json templates/process-tools/desktop/protocol.json
COPY templates/process-tools/desktop-full.json templates/process-tools/desktop-full.json
# The unit `hermitboxd join` installs, and the daemon.json `doctor` checks against, are compiled in.
COPY deploy/agentos.json deploy/daemon.json deploy/hermitboxd.service deploy/hermitboxd-vm-worker.service deploy/release-keys.pem deploy/
RUN cargo build --locked --release \
 && ./target/release/hermitboxd --version \
 && ./target/release/hermitbox-agent --version \
 && file target/release/hermitbox-agent | grep -q 'static' \
 && file target/release/hermitboxd | grep -q 'static' || { file target/release/hermitboxd; exit 1; }

# Bun 1.4.5: the multi-platform index Docker Hub serves for oven/bun:1.4.5 (docker buildx imagetools
# inspect), with linux/amd64 sha256:7c8e62d7… and linux/arm64 sha256:ecd90f2f….
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS javascript
WORKDIR /src
# Install dependencies from the workspace manifests alone so TypeScript edits reuse node_modules.
COPY package.json bun.lock ./
COPY control/package.json control/package.json
COPY edge/package.json edge/package.json
COPY cli/package.json cli/package.json
COPY sdk/typescript/package.json sdk/typescript/package.json
COPY integrations/rivet/package.json integrations/rivet/package.json
COPY integrations/celld/package.json integrations/celld/package.json
COPY integrations/postgres/package.json integrations/postgres/package.json
COPY integrations/cloudflare/package.json integrations/cloudflare/package.json
RUN bun install --frozen-lockfile
COPY control control
COPY edge edge
COPY cli cli
# The CLI's brand reads the design system's terminal colours and logo (cli/src/brand.ts), and
# `hermitbox example` packs the examples with what they take from elsewhere (cli/src/example-pack.ts;
# cli/test/example.test.ts holds this stage to every file the pack reads).
COPY site/public/design-system site/public/design-system
COPY site/public/OFL-1.1.txt site/public/favicon.svg site/public/
COPY infra/cache/limits.json infra/cache/limits.json
COPY examples examples
COPY site/src/agent.ts site/src/agent.ts
COPY sdk/typescript sdk/typescript
COPY integrations integrations
COPY openapi openapi
COPY agent/openapi.json agent/openapi.json
COPY Cargo.toml ./
COPY sdk/python/pyproject.toml sdk/python/pyproject.toml
COPY sdk/rust/Cargo.toml sdk/rust/Cargo.toml
# The server preset admits the images the VM bundle is proven with (cli/src/up-server.ts).
COPY templates/vm-tools/image-inputs.json templates/vm-tools/image-inputs.json
COPY templates/coding-agents/images.json templates/coding-agents/images.json
COPY templates/process-tools/artifacts.json templates/process-tools/artifacts-aarch64.json templates/process-tools/desktop-web.lock.json templates/process-tools/
COPY templates/desktop/jwm.xml templates/desktop/policy.py templates/desktop/web.py templates/desktop/
COPY templates/archive_retry.py templates/
COPY templates/stacks templates/stacks
# `hermitbox deploy cloudflare` packs the standalone Worker bundle and template (cli/src/deploy-cloudflare-pack.ts).
COPY deploy/platforms/cloudflare deploy/platforms/cloudflare
# The server preset's store unit starts the RustFS index this file pins (cli/src/up-units.ts).
COPY Dockerfile Dockerfile
COPY deploy/*.ts deploy/*.json deploy/release-keys.pem deploy/render-installer.sh deploy/install.sh deploy/
RUN bun run release:build \
 && bun build --compile deploy/image.ts --outfile dist/hermitbox-image

# In CI one cache export covers both compilers before the native and VM descriptors exist.
FROM scratch AS release-programs
COPY --from=build /src/target/release/hermitboxd /hermitboxd
COPY --from=javascript /src/dist/hermitbox /hermitbox

# Signing stays with the bundle job. Only its preview CLI depends on the run's public key.
FROM javascript AS bundle-cli
ARG HERMITBOX_PREVIEW_PUBLIC_KEY
RUN if [ -n "$HERMITBOX_PREVIEW_PUBLIC_KEY" ]; then bun control/tools/release.ts build-cli; fi

FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS agentos
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /source
COPY scripts/fetch-agentos.py scripts/fetch-agentos.py
COPY deploy/agentos.json deploy/agentos.NOTICE deploy/
COPY LICENSES/Apache-2.0.txt LICENSES/Apache-2.0.txt
# The pinned agentOS distribution is x86_64's; elsewhere the wasm tier is off and says why.
RUN if [ "$(uname -m)" = x86_64 ]; then python3 scripts/fetch-agentos.py /agentos; else mkdir /agentos; fi

# The namespaced process mode's helper: unmodified bubblewrap and libcap from the reviewed,
# digest-pinned archives, staged beside the agent (deploy/namespace-helper.py).
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS namespaces
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 zstd \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /source
COPY deploy/namespace-helper.py deploy/namespace-helper.py
COPY templates/archive_retry.py templates/
COPY templates/process-tools/archive_inputs.py templates/process-tools/mirrors.json templates/process-tools/helpers.lock.json \
     templates/process-tools/libraries.lock.json templates/process-tools/namespaces-aarch64.lock.json templates/process-tools/
RUN python3 -I deploy/namespace-helper.py /installed

FROM node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS node-userland
FROM ghcr.io/rustfs/rustfs:1.0.0@sha256:8cc9801755448b71a786705ce76692c77e14936cccd87cf2fc31842e58f4d1ff AS object-store
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates coreutils git curl python3 python3-pip build-essential binutils postgresql-17 libnss-wrapper util-linux nftables docker-cli tini \
 && docker --version \
 && rm -rf /var/lib/apt/lists/*
COPY --from=agentos /agentos /usr/local/lib/hermitbox/agentos
COPY --from=build /src/target/release/hermitboxd /hermitboxd
COPY --from=build /src/target/release/hermitbox-agent /usr/local/lib/hermitbox/hermitbox-agent
COPY --from=namespaces /installed/namespaces /usr/local/lib/hermitbox/namespaces
COPY deploy/process-tools/ /usr/local/lib/hermitbox/
COPY deploy/vm/ /usr/local/lib/hermitbox/
COPY --from=node-userland /usr/local/bin/node /usr/local/bin/node
COPY --from=node-userland /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY --from=object-store /usr/bin/rustfs /usr/local/bin/rustfs
COPY --from=bundle-cli /src/dist/hermitbox /usr/local/bin/hermitbox
COPY --from=javascript /src/dist/hermitbox-control /opt/hermitbox/hermitbox-control
COPY --from=javascript /src/dist/hermitbox-edge /opt/hermitbox/hermitbox-edge
COPY --from=javascript /src/dist/hermitbox-image /opt/hermitbox/hermitbox-image
COPY --from=javascript /src/target/release-assets/control /opt/hermitbox/control
COPY openapi /openapi
COPY deploy/daemon.json deploy/hermitboxd.service /deploy/
COPY deploy/process-facts.py /opt/hermitbox/process-facts.py
COPY LICENSE.md /LICENSE.md
COPY LICENSES/CDLA-Permissive-2.0.txt /licenses/CDLA-Permissive-2.0.txt
COPY LICENSES/Apache-2.0.txt /licenses/Apache-2.0.txt
COPY LICENSES/MIT.txt /licenses/MIT.txt
COPY deploy/webpki-roots.NOTICE /licenses/webpki-roots.NOTICE
COPY deploy/bundle.NOTICE /licenses/host-bundle.NOTICE
COPY deploy/notices/ /licenses/host-runtime/
ENV HERMITBOX_ASSET_DIR=/opt/hermitbox/control HERMITBOX_STATE_DIR=/var/lib/hermitbox HERMITBOX_HERMITBOXD_BIN=/hermitboxd
EXPOSE 8080
RUN install -d -m 1777 /var/lib/hermitbox
VOLUME ["/var/lib/hermitbox"]
LABEL org.opencontainers.image.source=https://github.com/hermitbox/hermitbox \
      org.opencontainers.image.licenses=AGPL-3.0-only \
      org.opencontainers.image.description="hermitbox control, edge and sandbox runtimes"
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/hermitbox/hermitbox-image"]

# Optional release artifact target; the default image keeps its original entrypoint and layers.
FROM runtime AS bundle
COPY deploy/bundle.py deploy/postgresql.json /source/deploy/
RUN python3 /source/deploy/bundle.py /bundle

FROM runtime AS release
