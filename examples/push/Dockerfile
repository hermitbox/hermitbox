# SPDX-License-Identifier: AGPL-3.0-only
# Preview container image for `examples/push` on Cloudflare Containers:
# provides Node, npm/npx (plus Wrangler), git, bash, tar/gzip, Python venv, and `sandbox-shim`.
FROM mirror.gcr.io/library/node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gzip \
    python3 \
    python3-pip \
    python3-venv \
    tar \
  && ln -sf /usr/bin/python3 /usr/bin/python \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

RUN mkdir -p /data
WORKDIR /data
