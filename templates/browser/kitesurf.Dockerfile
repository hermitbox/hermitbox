# SPDX-License-Identifier: AGPL-3.0-only
# The browser-kitesurf template: the browser image with Kitesurf 2026.12.3 (Apache-2.0, with
# MPL-2.0 Stylo; see KITESURF-SOURCE.txt) added, so only a sandbox that asks for Kitesurf pulls
# its bytes. Its upstream image's workerd and engine files are copied unmodified from the amd64
# manifest pinned by digest, with the two variables that image sets itself (its version, and CDP
# evaluation on V8). It runs as its own program, started by start.cjs; nothing links it.
ARG BROWSER_IMAGE=alpine:hermitbox-browser
FROM ghcr.io/cloudflare/kitesurf@sha256:c864071c8b3defb76599a0c4018450aaf23e60a334453ccd941d081e52350636 AS kitesurf
FROM scratch AS kitesurf-files
COPY --from=kitesurf /opt/kitesurf /opt/kitesurf
COPY --from=kitesurf /usr/local/bin/workerd /opt/hermitbox/kitesurf/workerd
ADD --chmod=644 --checksum=sha256:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 \
    https://raw.githubusercontent.com/cloudflare/kitesurf/df8f5bbd21fde8f606eff4b034f6f13632a5f678/LICENSE /opt/hermitbox/kitesurf/LICENSE
ADD --chmod=644 --checksum=sha256:e406ac51ccb9388b7db50e46371bfd0d85658d2e26c4fac4044bca7d1bbb947a \
    https://raw.githubusercontent.com/cloudflare/kitesurf/df8f5bbd21fde8f606eff4b034f6f13632a5f678/NOTICE /opt/hermitbox/kitesurf/NOTICE
COPY KITESURF-SOURCE.txt /opt/hermitbox/kitesurf/SOURCE.txt
FROM ${BROWSER_IMAGE}
COPY --from=kitesurf-files / /
ENV HERMITBOX_KITESURF=/opt/hermitbox/kitesurf/workerd KITESURF_VERSION=2026.12.3 KITESURF_NATIVE_EVAL=1
