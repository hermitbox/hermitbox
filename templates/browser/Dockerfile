# SPDX-License-Identifier: AGPL-3.0-only
# Lightpanda 1.0.7 (AGPL-3.0, see LIGHTPANDA-SOURCE.txt): its unmodified x86_64 release binary,
# checked by digest, with its licence. It runs as its own program, started by start.cjs; nothing
# links it.
FROM scratch AS lightpanda
ADD --chmod=755 --checksum=sha256:955491863b0eec8c92a2093697205d331a8944174965ba3f772c67492e3a4d16 \
    https://github.com/lightpanda-io/browser/releases/download/1.0.7/lightpanda-x86_64-linux /lightpanda
ADD --chmod=644 --checksum=sha256:8486a10c4393cee1c25392769ddd3b2d6c242d6ec7928e1414efff7dfb2f07ef \
    https://raw.githubusercontent.com/lightpanda-io/browser/a2814cbe8786478ac717ca7cce21f58125b869cb/LICENSE /LICENSE
COPY LIGHTPANDA-SOURCE.txt /SOURCE.txt
# Kitesurf 2026.12.3 (Apache-2.0, with MPL-2.0 Stylo; see KITESURF-SOURCE.txt): its upstream
# image's workerd and engine files, unmodified, from the amd64 manifest pinned by digest, with the
# two variables that image sets itself (its version, and CDP evaluation on V8).
FROM ghcr.io/cloudflare/kitesurf@sha256:c864071c8b3defb76599a0c4018450aaf23e60a334453ccd941d081e52350636 AS kitesurf
FROM scratch AS kitesurf-files
COPY --from=kitesurf /opt/kitesurf /opt/kitesurf
COPY --from=kitesurf /usr/local/bin/workerd /opt/hermitbox/kitesurf/workerd
ADD --chmod=644 --checksum=sha256:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 \
    https://raw.githubusercontent.com/cloudflare/kitesurf/df8f5bbd21fde8f606eff4b034f6f13632a5f678/LICENSE /opt/hermitbox/kitesurf/LICENSE
ADD --chmod=644 --checksum=sha256:e406ac51ccb9388b7db50e46371bfd0d85658d2e26c4fac4044bca7d1bbb947a \
    https://raw.githubusercontent.com/cloudflare/kitesurf/df8f5bbd21fde8f606eff4b034f6f13632a5f678/NOTICE /opt/hermitbox/kitesurf/NOTICE
COPY KITESURF-SOURCE.txt /opt/hermitbox/kitesurf/SOURCE.txt
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:bc4fbb329a25287ed23e9216c97063646abdd1bf2da669a9895fa3e2078b2302 AS prepared
WORKDIR /opt/hermitbox/browser
COPY package.json package-lock.json start.cjs sandbox.cjs screenshot.cjs ./
RUN --mount=type=secret,id=proxy_ca \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    npm ci --omit=dev --ignore-scripts && \
    find /ms-playwright -mindepth 1 -maxdepth 1 ! -name 'chromium_headless_shell-1254' ! -name 'ffmpeg-1013' -exec rm -rf '{}' + && \
    chmod -R a+rX /opt/hermitbox/browser
COPY --from=lightpanda / /opt/hermitbox/lightpanda/
COPY --from=kitesurf-files / /
# Flatten the sanitized donor: proprietary Widevine never enters a published layer.
FROM scratch
COPY --from=prepared / /
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright HERMITBOX_TOOL_TEMPLATE=browser \
    HERMITBOX_LIGHTPANDA=/opt/hermitbox/lightpanda/lightpanda \
    HERMITBOX_KITESURF=/opt/hermitbox/kitesurf/workerd \
    KITESURF_VERSION=2026.12.3 KITESURF_NATIVE_EVAL=1
WORKDIR /data
CMD ["node", "/opt/hermitbox/browser/start.cjs"]
