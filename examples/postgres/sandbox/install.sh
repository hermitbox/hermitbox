#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the template every visitor's database is made from, once per host, on alpine:3.22 with
# internet: PostgreSQL 18 and psql (theseus-rs' musl build, checked against its sha256), and three
# of Alpine's own packages, checked by apk: openssl, which makes each database's TLS key;
# nss_wrapper, which names the sandbox's user for PostgreSQL; and socat, which answers on port 5432
# from the sandbox's first moment and holds a connection until PostgreSQL takes it. Then it makes the cluster, so a
# visitor's database starts in a second instead of initdb's ten. All of it goes under /data, the
# one directory a template keeps.
set -eu
version=18.7.0
case "$(uname -m)" in
  x86_64) triple=x86_64-unknown-linux-musl; sha=d1aa6f1a7bd9b746897562e73e99c0e66a099038faeda69d60c3cb00c157faa1 ;;
  *) echo "This template is built for x86_64 hosts; this one is $(uname -m)." >&2; exit 1 ;;
esac
root=/data/postgres
stage=$(mktemp -d /data/.postgres-XXXXXX)
trap 'rm -rf "$stage"' EXIT
wget -q -O "$stage/pg.tgz" \
  "https://github.com/theseus-rs/postgresql-binaries/releases/download/$version/postgresql-$version-$triple.tar.gz"
echo "$sha  $stage/pg.tgz" | sha256sum -c -s
mkdir "$stage/pg"
tar -xzf "$stage/pg.tgz" -C "$stage/pg" --strip-components 1
rm "$stage/pg.tgz"
cd "$stage/pg"
# What a database server never loads: headers, the JIT (LLVM), PL/Python, ECPG. The bundled
# OpenSSL 3.1 goes too, so PostgreSQL loads Alpine's OpenSSL 3.5, which has ML-KEM key exchange.
rm -rf include lib/bitcode lib/libLLVM-* lib/llvmjit* lib/python3* lib/libpython3* lib/plpython* \
  lib/libecpg* lib/libpgtypes* lib/libssl.so.3 lib/libcrypto.so.3
apk --no-cache fetch -q -o "$stage" openssl nss_wrapper socat 2>/dev/null
set -- "$stage"/openssl-*.apk "$stage"/nss_wrapper-*.apk "$stage"/socat-*.apk
apk verify -q "$@"
mkdir "$stage/apk"
for package in "$@"; do
  tar -xzf "$package" -C "$stage/apk" 2>/dev/null
done
mv "$stage/apk/usr/bin/openssl" bin/openssl
mv "$stage/apk/usr/bin/socat1" bin/socat
# The package's .so is a link to the versioned file; copy the file itself.
cat "$stage/apk/usr/lib/libnss_wrapper.so" > lib/libnss_wrapper.so
./bin/postgres --version
./bin/openssl version
LD_LIBRARY_PATH=lib ./bin/socat -V | sed -n 2p
cd /data
rm -rf "$root"
mv "$stage/pg" "$root"
chmod -R a+rX "$root"
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$here/identity.sh"
# The cluster's password is random and thrown away: each database's first start sets its own.
umask 077
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$stage/pwfile"
rm -rf /data/pgdata
"$root/bin/initdb" -D "$stage/pgdata" -U admin --pwfile="$stage/pwfile" -A scram-sha-256 \
  -E UTF8 --locale=C.UTF-8 >/dev/null
# The visitor's role owns its database but isn't a superuser, so nothing it runs writes a file
# outside the database's own (no COPY TO a file or a program, no server file functions).
printf '%s\n' 'CREATE ROLE postgres LOGIN CREATEDB' 'ALTER DATABASE postgres OWNER TO postgres' |
  "$root/bin/postgres" --single -D "$stage/pgdata" postgres >/dev/null
# Every connection from outside comes through socat on 127.0.0.1 and needs the password, over
# TLS. Inside the sandbox: its own socket, which the page's query box uses through Hermitbox's exec.
cat > "$stage/pgdata/pg_hba.conf" <<'HBA'
local   all  all                 trust
hostssl all  postgres  127.0.0.1/32   scram-sha-256
HBA
cat >> "$stage/pgdata/postgresql.conf" <<'CONF'
listen_addresses = '127.0.0.1'
port = 5433
unix_socket_directories = '/data/socket'
max_connections = 20
shared_buffers = 32MB
ssl = on
ssl_cert_file = 'server.crt'
ssl_key_file = 'server.key'
ssl_min_protocol_version = 'TLSv1.2'
ssl_groups = 'X25519MLKEM768:X25519:prime256v1'
temp_file_limit = '256MB'
CONF
mv "$stage/pgdata" /data/pgdata
