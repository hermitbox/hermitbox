#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
# Which suites a change can reach, from the files it touches (FILE: one path a line). Writes, each
# true or false, to $GITHUB_OUTPUT:
#
#   rust               CI's Rust suites: format, clippy, cargo's tests, kernel policy, BPF, deny.
#   gvisor             gVisor Docker and tool-template suites (runs nightly unless its files change).
#   workspaces         CI's TypeScript and Python workspaces: their build and checks.
#   docs_only          Every changed file is docs/site/prose alone (skips release binary build and
#                      Python AI framework matrix in workspaces, keeping full site/lint/typecheck/tests).
#   acceptance         CI's acceptance of the installed product (ci-acceptance.yml).
#   hosts              Any host: the host bundle, the CLI that installs it, and host acceptance.
#   hosts_full_distros Any host's full 13-distro matrix (runs nightly and on install/bundle changes).
#   vm                 VM experiments: the VM runtime, its images and KVM.
#   engines            Rootless engines: the daemon against rootless Docker and Podman.
#   stacks             Extended stack E2E tests (runs nightly and when templates/stacks/ changes).
#   coding_agents      Coding-agent E2E tests (runs nightly and when coding-agent files change).
#   release            The change only raises the version (scripts/version-only.py, RELEASE true):
#                      runs the release's builds and version checks instead, whatever FILE lists.
#
# A file reaches every suite unless it is named below as read by some alone, so a new kind of file
# is tested everywhere until someone names it here. No FILE, or an empty one, reaches every suite.
#
#   scripts/changed-suites.sh FILE [RELEASE]
set -euo pipefail
shopt -s extglob

suites=(rust gvisor workspaces acceptance hosts hosts_full_distros vm engines stacks coding_agents)
for suite in "${suites[@]}" docs_only release; do printf -v "$suite" false; done
reach() {
  local suite
  for suite in "$@"; do printf -v "$suite" true; done
}

if [ "${2:-}" = true ]; then
  reach workspaces release
elif [ ! -s "${1:-}" ]; then
  reach "${suites[@]}"
else
  all_docs=true
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    case "$file" in
      # Prose the product or its acceptance reads too.
      README.md | LICENSE.md | docs/get-started/cli.md | docs/get-started/http.md \
        | docs/get-started/python.md | docs/get-started/quickstart.md \
        | docs/get-started/rust.md | docs/get-started/typescript.md | docs/guides/webhooks.md \
        | docs/integrations/* | docs/licences/*)
        all_docs=false
        reach workspaces acceptance hosts ;;
      sdk/typescript/README.md | sdk/python/README.md | sdk/rust/README.md | docs/upstream/*)
        all_docs=false
        reach workspaces acceptance ;;
      # The design system's terminal colours and logo, compiled into the CLI (cli/src/brand.ts).
      site/public/design-system/tokens.css | site/src/agent.ts)
        all_docs=false
        reach workspaces acceptance hosts ;;
      # Static docs site tools and content config (read by acceptance's site-callers.ts).
      site/src/content.config.ts | site/tools/* | site/check.ts)
        all_docs=false
        reach workspaces acceptance ;;
      # Pure documentation, prose, static docs site pages/assets, and REUSE metadata.
      # docs/reference/capabilities.md's link check runs inside control/test/compare-links.test.ts.
      docs/* | +([!/]).md | site/* | infra/docs/* | REUSE.toml)
        reach workspaces ;;
      # Cache worker and other infra workers outside docs.
      infra/*)
        all_docs=false
        reach workspaces ;;
      # Dockerfile copies LICENSES/* into the release image and host bundle; REUSE also reads them.
      LICENSES/*)
        all_docs=false
        reach workspaces acceptance hosts ;;
      # Coding-agent templates, generator, and E2E suites.
      templates/coding-agents/* | sdk/typescript/src/coding-agents* | sdk/typescript/generate-coding-agents.ts)
        all_docs=false
        reach workspaces acceptance hosts coding_agents ;;
      cli/e2e/coding-agents*)
        all_docs=false
        reach workspaces acceptance coding_agents ;;
      # Stack templates: compiled into the CLI and tested by stack E2E suites, never Rust/VM/engines.
      templates/stacks/*)
        all_docs=false
        reach workspaces acceptance hosts stacks ;;
      # Prose inside another directory: never cargo's, but a template may carry it as a file.
      *.md)
        all_docs=false
        reach workspaces acceptance hosts vm engines ;;
      # gVisor acceptance and isolation routing.
      control/e2e/gvisor-tools.e2e.test.ts)
        all_docs=false
        reach workspaces acceptance gvisor ;;
      control/src/isolation.ts)
        all_docs=false
        reach workspaces acceptance hosts gvisor ;;
      # CLI tests, E2E suites, and installer/host-preset commands.
      cli/test/*)
        all_docs=false
        reach workspaces ;;
      cli/e2e/*)
        all_docs=false
        reach workspaces acceptance ;;
      cli/src/up* | cli/src/install* | cli/src/bundle* | cli/src/local*)
        all_docs=false
        reach workspaces acceptance hosts hosts_full_distros ;;
      cli/*)
        all_docs=false
        reach workspaces acceptance hosts ;;
      # The workspaces' tests: their checks, and the end-to-end suites that import them.
      control/test/* | control/e2e/* | edge/test/* | sdk/typescript/test/* | integrations/*/test/* \
        | integrations/*/e2e/*)
        all_docs=false
        reach workspaces acceptance ;;
      # The release image carries sdk/python's pyproject.toml and sdk/rust's Cargo.toml alone; acceptance runs both SDKs.
      sdk/python/pyproject.toml)
        all_docs=false
        reach workspaces acceptance hosts ;;
      sdk/rust/Cargo.toml)
        all_docs=false
        reach rust workspaces acceptance hosts ;;
      sdk/rust/*)
        all_docs=false
        reach rust workspaces acceptance ;;
      sdk/python/* | tsconfig.json)
        all_docs=false
        reach workspaces acceptance ;;
      biome.json)
        all_docs=false
        reach workspaces ;;
      # Compiled into the CLI as hermitbox db's COPY guard (cli/src/db-names.ts).
      examples/postgres/src/wire.ts)
        all_docs=false
        reach workspaces acceptance hosts ;;
      # Examples (AI framework and app builder).
      examples/app-builder/*)
        all_docs=false
        reach workspaces acceptance ;;
      examples/*)
        all_docs=false
        reach workspaces ;;
      # Compiled into the CLI, control and edge, which the host bundle and the release image carry.
      control/* | edge/* | sdk/typescript/* | integrations/*)
        all_docs=false
        reach workspaces acceptance hosts ;;
      # gVisor deployment scripts.
      deploy/gvisor.sh | deploy/gvisor.json | deploy/gvisor-upgrade.ts | deploy/image-tier.ts)
        all_docs=false
        reach rust gvisor workspaces acceptance hosts ;;
      # Process-tools and installer bundle changes exercise full distro matrix on Any host.
      templates/process-tools/* | deploy/install.sh | deploy/render-installer.sh | deploy/bundle.py \
        | deploy/postgresql.json | deploy/namespace-helper.py | deploy/hermitboxd.service)
        all_docs=false
        reach workspaces acceptance hosts hosts_full_distros ;;
      # The VM runtime's Rust (and helper imports from hermitboxd), as VM experiments' pull requests name it.
      src/runtime/vm.rs | src/runtime/vm/* | src/config/vm.rs | src/probe/kvm.rs \
        | src/durable.rs | src/tls.rs | src/tree.rs | agent/src/vm_* | agent/src/transfer_target.rs)
        all_docs=false
        reach rust acceptance hosts vm engines ;;
      agent/tests/vm_* | tests/vm.rs)
        all_docs=false
        reach rust vm engines ;;
      vm-image/*)
        all_docs=false
        reach rust vm hosts ;;
      # Docker/gVisor Rust runtime and tests.
      src/runtime/docker.rs | src/runtime/docker/* | src/runtime/configured.rs | src/runtime.rs \
        | src/probe/tiers.rs | src/doctor/tiers.rs)
        all_docs=false
        reach rust gvisor acceptance hosts engines ;;
      tests/docker.rs | tests/docker/* | tests/multi_tier.rs)
        all_docs=false
        reach rust gvisor engines ;;
      # The daemon and its guest agent, built into every image and bundle.
      src/* | agent/src/* | bpf/* | Cargo.lock | agent/Cargo.toml)
        all_docs=false
        reach rust acceptance hosts engines ;;
      # Cargo's tests: no image or bundle carries them.
      tests/* | agent/tests/* | agent/examples/* | agent/benches/*)
        all_docs=false
        reach rust engines ;;
      clippy.toml | rustfmt.toml | deny.toml)
        all_docs=false
        reach rust ;;
      *)
        all_docs=false
        reach "${suites[@]}" ;;
    esac
  done < "$1"
  if [ "$all_docs" = true ]; then
    reach docs_only
  fi
fi

for suite in "${suites[@]}" docs_only release; do
  printf '%s=%s\n' "$suite" "${!suite}"
done | tee -a "${GITHUB_OUTPUT:-/dev/null}"
