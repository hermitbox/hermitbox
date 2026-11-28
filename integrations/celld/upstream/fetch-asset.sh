#!/bin/sh
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: Apache-2.0
# Fetch one release lock entry via its immutable API URL or its public release URL.
set -eu

api_url=$1
release_url=$2
digest=$3
archive=$4
api_token=${HERMITBOX_ASSET_API_TOKEN:?}
unset HERMITBOX_ASSET_API_TOKEN

partial=$(mktemp -- "$archive.XXXXXX")
trap 'rm -f -- "$partial"' EXIT

# curl reads the job's bounded GET retry settings from CURL_HOME.
status=$(curl -fsSL --proto-redir '=https' -w '%{http_code}' -o "$partial" \
    -H 'Accept: application/octet-stream' -H "Authorization: Bearer $api_token" -- "$api_url") || {
    error=$?
    # curl(1): host resolution, connection and timeout errors, or a transient HTTP response.
    case "$error:$status" in
        6:*|7:*|28:*|22:429|22:5[0-9][0-9]) ;;
        *) exit "$error" ;;
    esac
    echo 'Asset API unavailable; trying the pinned public release URL' >&2
    curl -fsSL --proto-redir '=https' -o "$partial" -- "$release_url"
}

printf '%s  %s\n' "$digest" "$partial" | sha256sum -c -
mv -- "$partial" "$archive"
