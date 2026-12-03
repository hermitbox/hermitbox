# SPDX-License-Identifier: Apache-2.0
# The app builder as a service of its own, beside a Hermitbox it reaches over HERMITBOX_API_URL and
# HERMITBOX_API_KEY. Built from the repository's root: docker build -f examples/app-builder/Dockerfile .
# Bun 1.4.5: the same pinned index as the root Dockerfile.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
# Export makes a git repository of a project's files on this machine.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --filter hermitbox-example-app-builder
# /data keeps which sandbox belongs to which app; a volume there keeps it across deploys.
RUN mkdir -p /data && chown bun:bun /data
ENV APP_BUILDER_STATE=/data/projects.json
USER bun
CMD ["bun", "examples/app-builder/serve.ts"]
