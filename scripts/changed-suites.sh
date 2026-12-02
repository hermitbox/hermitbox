#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Which suites a change can reach, from the files it touches (FILE: one path a line). Writes, each
# true or false, to $GITHUB_OUTPUT:
#
#   rust        CI's Rust suites: format, clippy, cargo's tests, the kernel policy, the BPF
#               verifier, cargo-deny.
#   workspaces  CI's TypeScript and Python workspaces: their build and checks.
#   acceptance  CI's acceptance of the installed product (ci-acceptance.yml): the daemon and
#               release image, the end-to-end suites, the one-box install.
#   hosts       Any host: the host bundle, the CLI that installs it, and the hosts it installs on.
#   vm          VM experiments: the VM runtime, its images and KVM.
#   engines     Rootless engines: the daemon against rootless Docker and Podman.
#   release     The change only raises the version (scripts/version-only.py, RELEASE true): it
#               reaches none of the suites above but the workspaces', and runs the release's
#               builds and version checks instead, whatever FILE lists.
#
# A file reaches every suite unless it is named below as read by some alone, so a new kind of file
# is tested everywhere until someone names it here. No FILE, or an empty one, reaches every suite.
#
#   scripts/changed-suites.sh FILE [RELEASE]
set -euo pipefail
shopt -s extglob

suites=(rust workspaces acceptance hosts vm engines)
for suite in "${suites[@]}" release; do printf -v "$suite" false; done
reach() {
  local suite
  for suite in "$@"; do printf -v "$suite" true; done
}

if [ "${2:-}" = true ]; then
  reach workspaces release
elif [ ! -s "${1:-}" ]; then
  reach "${suites[@]}"
else
  while IFS= read -r file; do
    case "$file" in
      # Prose the product or its acceptance reads too. The README's examples run on Any host's
      # hosts and in the one-box install, which also carries LICENSE.md. The SDKs' READMEs and the
      # caller pages' blocks (site/tools/sources.ts) run against a real daemon,
      # docs/reference/capabilities.md's links are checked there, and the release build reads
      # docs/integrations/github-actions.md. docs/upstream/ and docs/integrations/ feed
      # acceptance's patches and examples, docs/licences/ the bundles.
      README.md | LICENSE.md | docs/get-started/cli.md | docs/get-started/http.md \
        | docs/get-started/python.md | docs/get-started/quickstart.md \
        | docs/get-started/rust.md | docs/get-started/typescript.md | docs/guides/webhooks.md \
        | docs/integrations/* | docs/licences/*) reach workspaces acceptance hosts ;;
      sdk/typescript/README.md | sdk/python/README.md | sdk/rust/README.md | docs/reference/capabilities.md | docs/upstream/*)
        reach workspaces acceptance ;;
      # The rest of docs/ and the prose at the top: read by the workspaces' own checks alone (the
      # site, docs/reference/api.md is generated).
      docs/* | +([!/]).md) reach workspaces ;;
      # The docs site is checked by the workspaces' checks and acceptance's live caller suite.
      site/*) reach workspaces acceptance ;;
      # Workers under infra/ and REUSE.toml are checked by CI's workspaces and REUSE lint alone.
      infra/* | REUSE.toml) reach workspaces ;;
      # Dockerfile copies LICENSES/* into the release image and host bundle; REUSE also reads them.
      LICENSES/*) reach workspaces acceptance hosts ;;
      # Prose inside another directory: never cargo's, but a template may carry it as a file.
      *.md) reach workspaces acceptance hosts vm engines ;;
      # The workspaces' tests: their checks, and the end-to-end suites that import them.
      control/test/* | control/e2e/* | edge/test/* | sdk/typescript/test/* | integrations/*/test/* \
        | integrations/*/e2e/*) reach workspaces acceptance ;;
      # The release image carries sdk/python's pyproject.toml and sdk/rust's Cargo.toml alone; acceptance runs both SDKs.
      sdk/python/pyproject.toml) reach workspaces acceptance hosts ;;
      sdk/rust/Cargo.toml) reach rust workspaces acceptance hosts ;;
      sdk/rust/*) reach rust workspaces acceptance ;;
      sdk/python/* | tsconfig.json) reach workspaces acceptance ;;
      biome.json) reach workspaces ;;
      # Compiled into the CLI, control and edge, which the host bundle and the release image carry.
      control/* | edge/* | sdk/typescript/* | integrations/*) reach workspaces acceptance hosts ;;
      # The VM runtime's Rust, as VM experiments' pull requests name it.
      src/runtime/vm.rs | src/runtime/vm/* | src/config/vm.rs | src/probe/kvm.rs | agent/src/vm_* \
        | agent/src/transfer_target.rs) reach rust acceptance hosts vm engines ;;
      agent/tests/vm_* | tests/vm.rs) reach rust vm engines ;;
      vm-image/*) reach rust vm hosts ;;
      # The daemon and its guest agent, built into every image and bundle. agent/openapi.json,
      # openapi/, Cargo.toml and rust-toolchain.toml are read by every side.
      src/* | agent/src/* | bpf/* | Cargo.lock | agent/Cargo.toml) reach rust acceptance hosts engines ;;
      # Cargo's tests: no image or bundle carries them.
      tests/* | agent/tests/* | agent/examples/* | agent/benches/*) reach rust engines ;;
      clippy.toml | rustfmt.toml | deny.toml) reach rust ;;
      *) reach "${suites[@]}" ;;
    esac
  done < "$1"
fi
for suite in "${suites[@]}" release; do printf '%s=%s\n' "$suite" "${!suite}"; done | tee -a "${GITHUB_OUTPUT:-/dev/null}"
