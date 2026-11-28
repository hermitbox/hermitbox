#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# The project supplies source_checksums and build_project, then passes its server command.
watch_build() {
  if [ "$1" = --build ]; then
    build_project
    return
  fi
  shift
  server=
  builder=
  stop_server() {
    if [ -n "$server" ]; then
      kill "$server" 2>/dev/null || true
      wait "$server" 2>/dev/null || true
      server=
    fi
  }
  cleanup() {
    if [ -n "$builder" ]; then
      # The compiler and its subprocesses run in their own session.
      kill -TERM "-$builder" 2>/dev/null || kill "$builder" 2>/dev/null || true
    fi
    stop_server
    if [ -n "$builder" ]; then wait "$builder" 2>/dev/null || true; fi
  }
  trap 'exit 0' HUP INT TERM
  trap cleanup EXIT
  previous=
  while :; do
    # cksum includes each relative filename as well as its content checksum.
    current=$(source_checksums | LC_ALL=C sort | cksum)
    if [ "$current" != "$previous" ]; then
      previous=$current
      setsid sh "$0" --build &
      builder=$!
      if wait "$builder"; then
        stop_server
        "$@" &
        server=$!
      fi
      builder=
    fi
    sleep 0.3
  done
}
