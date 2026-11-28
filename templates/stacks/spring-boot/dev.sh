#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
. ./scripts/watch-build.sh
mkdir -p .hermitbox
source_checksums() {
  find src/main pom.xml -type f -exec cksum {} \;
}
build_project() {
  sh mvnw -B -C -DskipTests package &&
    cp target/server.jar .hermitbox/server.next.jar && mv .hermitbox/server.next.jar .hermitbox/server.jar
}
watch_build "${1-}" java -jar .hermitbox/server.jar
