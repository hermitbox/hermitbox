# SPDX-License-Identifier: AGPL-3.0-only
# Exercise the documented rclone fallback with the same audited dependency set.
ARG NATIVE_IMAGE=ghcr.io/hermitbox/hermitbox-tools:latest
FROM ${NATIVE_IMAGE}
RUN set -eu; \
    while preferred="$(command -v mount-s3)"; do rm "$preferred"; done; \
    command -v rclone
