# SPDX-License-Identifier: AGPL-3.0-only
# Optional sandbox container image when deploying with `--dockerfile`.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gzip \
    python3 \
    tar \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

RUN mkdir -p /data
WORKDIR /data
