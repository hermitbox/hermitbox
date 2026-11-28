#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
. ./scripts/watch-build.sh
mkdir -p .hermitbox/classes
source_checksums() {
  find . -name '*.java' -type f -exec cksum {} \;
}
build_project() {
  # Keep the running JVM's classpath intact when javac writes partial output on an error.
  rm -rf .hermitbox/classes.next && mkdir .hermitbox/classes.next &&
    javac -d .hermitbox/classes.next Main.java &&
    rm -rf .hermitbox/classes && mv .hermitbox/classes.next .hermitbox/classes
}
watch_build "${1-}" java -cp .hermitbox/classes Main
