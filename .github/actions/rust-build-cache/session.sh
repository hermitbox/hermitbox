#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
#
# Configure sccache WebDAV against cache.hbx.sh (Cloudflare R2).
# Trusted runs on main exchange a GitHub OIDC token for a 2-hour HS256 write
# session at POST /token; pull requests, forks, and topic branches read only.
set -euo pipefail

cache_url="${HERMITBOX_CACHE_URL:-https://cache.hbx.sh}"
repo_slug="${HERMITBOX_SCCACHE_REPO:-hermitbox}"
endpoint="${cache_url%/}/sccache/${repo_slug}"
expected_repo="hermitbox/${repo_slug}"
if [ "$repo_slug" = "hermitbox" ]; then
  expected_repo="hermitbox/hermitbox"
fi

is_trusted_main() {
  [ "${GITHUB_REPOSITORY:-}" = "$expected_repo" ] || return 1
  [ "${GITHUB_REF:-}" = "refs/heads/main" ] || return 1
  case "${GITHUB_EVENT_NAME:-}" in
    push|workflow_dispatch|schedule) ;;
    *) return 1 ;;
  esac
  [ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] && [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]
}

mode="READ_ONLY"
session=""

if is_trusted_main; then
  sep="&"
  case "$ACTIONS_ID_TOKEN_REQUEST_URL" in
    *\?*) sep="&" ;;
    *) sep="?" ;;
  esac
  oidc=""
  if oidc_json=$(curl -fsSL --retry 2 --max-time 10 \
      -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
      "${ACTIONS_ID_TOKEN_REQUEST_URL}${sep}audience=${cache_url%/}" 2>/dev/null); then
    oidc=$(printf '%s' "$oidc_json" | jq -er '.value' 2>/dev/null || true)
  fi
  if [ -n "$oidc" ]; then
    if session_json=$(curl -fsSL --retry 2 --max-time 15 -X POST \
        -H "User-Agent: hermitbox-ci/1 (+https://github.com/hermitbox/hermitbox)" \
        -H "Authorization: Bearer ${oidc}" \
        "${cache_url%/}/token" 2>/dev/null); then
      session=$(printf '%s' "$session_json" | jq -er '.token' 2>/dev/null || true)
    fi
  fi
  if [ -n "$session" ]; then
    printf '::add-mask::%s\n' "$session"
    mode="READ_WRITE"
  else
    echo "::warning::Could not mint cache.hbx.sh write session; falling back to READ_ONLY"
  fi
fi

{
  echo "SCCACHE_WEBDAV_ENDPOINT=${endpoint}"
  echo "SCCACHE_WEBDAV_RW_MODE=${mode}"
  echo "SCCACHE_IDLE_TIMEOUT=0"
  if [ -n "$session" ]; then
    echo "SCCACHE_WEBDAV_TOKEN=${session}"
    echo "HERMITBOX_CACHE_SESSION=${session}"
  fi
} >> "$GITHUB_ENV"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "Rust build cache: ${endpoint} (${mode})" >> "$GITHUB_STEP_SUMMARY"
fi
