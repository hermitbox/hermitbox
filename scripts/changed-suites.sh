#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Which of CI's suites a change can reach, from the files it touches (FILE: one path a line).
# Writes rust=true|false (the daemon's Rust suites: format, clippy, cargo's tests, the kernel
# policy, the BPF verifier, cargo-deny) and workspaces=true|false (the TypeScript and Python
# workspaces' build and checks) to $GITHUB_OUTPUT.
#
# A file reaches both unless it is named below as read by one side alone, so a new kind of file is
# tested everywhere until someone names it here. No FILE, or an empty one, reaches both.
#
#   scripts/changed-suites.sh FILE
set -euo pipefail

rust=false
workspaces=false
if [ ! -s "${1:-}" ]; then
  rust=true
  workspaces=true
else
  while IFS= read -r file; do
    case "$file" in
      # Never read by cargo, the Rust tests or the steps that run them. Prose is read by the
      # workspaces' own checks (docs/api.md is generated, the README's example runs).
      control/* | edge/* | sdk/typescript/* | sdk/python/* | integrations/* | biome.json | tsconfig.json \
        | docs/* | *.md) workspaces=true ;;
      # Read by cargo and the Rust tests alone. agent/openapi.json, openapi/, Cargo.toml and
      # rust-toolchain.toml are read by both sides.
      src/* | agent/src/* | agent/tests/* | agent/examples/* | agent/benches/* | tests/* | bpf/* \
        | vm-image/* | Cargo.lock | agent/Cargo.toml | clippy.toml | rustfmt.toml | deny.toml) rust=true ;;
      *)
        rust=true
        workspaces=true
        ;;
    esac
  done < "$1"
fi
printf 'rust=%s\nworkspaces=%s\n' "$rust" "$workspaces" | tee -a "${GITHUB_OUTPUT:-/dev/null}"
