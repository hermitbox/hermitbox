#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
mkdir -p .hermitbox
HERMITBOX_MONGODB_STATE=$(mktemp -d "$PWD/.hermitbox/mongodb-test-XXXXXX")
export HERMITBOX_MONGODB_STATE
trap 'rm -rf "$HERMITBOX_MONGODB_STATE"' EXIT
mongosh --nodb --norc --quiet --file test.js
