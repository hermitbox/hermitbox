#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Every database's entrypoint. First, before anything else, socat answers on port 5432: a
# connection that woke the sandbox finds it listening and waits there until PostgreSQL (on
# 127.0.0.1:5433) is ready for it, which /tmp/ready marks (/tmp is in memory, so a boot clears
# it). On its first start the cluster gets the visitor's password (the
# POSTGRES_PASSWORD secret) and a TLS key of its own. A stop asks PostgreSQL for a fast shutdown,
# so it ends cleanly with clients attached.
set -eu
pg=/data/postgres
data=/data/pgdata
export LD_LIBRARY_PATH=$pg/lib
"$pg/bin/socat" TCP-LISTEN:5432,fork,reuseaddr,backlog=64 \
  EXEC:"sh /data/.hermitbox-postgres/hold.sh" &
relay=$!
. /data/.hermitbox-postgres/identity.sh
umask 077
mkdir -p /data/socket
rm -f "$data/postmaster.pid"
if [ ! -f "$data/server.key" ]; then
  : "${POSTGRES_PASSWORD:?The first start needs the POSTGRES_PASSWORD secret}"
  case "$POSTGRES_PASSWORD" in
    *[!A-Za-z0-9_-]*) echo 'POSTGRES_PASSWORD holds letters, digits, - and _ only.' >&2; exit 1 ;;
  esac
  echo "ALTER ROLE postgres PASSWORD '$POSTGRES_PASSWORD';" |
    "$pg/bin/postgres" --single -D "$data" -j postgres >/dev/null
  "$pg/bin/openssl" req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -sha384 -nodes \
    -days 3650 -subj /CN=postgres -keyout "$data/server.key.new" -out "$data/server.crt" 2>/dev/null
  mv "$data/server.key.new" "$data/server.key"
fi
"$pg/bin/postgres" -D "$data" &
child=$!
trap 'kill -INT "$child" 2>/dev/null; kill "$relay" 2>/dev/null' TERM INT
until "$pg/bin/pg_isready" -q -h /data/socket -p 5433; do
  kill -0 "$child" 2>/dev/null || break
  sleep 0.05
done
touch /tmp/ready
wait "$child" || true
wait "$child" 2>/dev/null || true
kill "$relay" 2>/dev/null || true
