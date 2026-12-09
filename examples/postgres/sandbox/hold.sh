# SPDX-License-Identifier: AGPL-3.0-only
# Run by socat for each connection to port 5432, with the connection on its standard input and
# output: it waits until start.sh marks PostgreSQL ready, then hands the connection to it.
while [ ! -e /tmp/ready ]; do sleep 0.05; done
exec /data/postgres/bin/socat - TCP:127.0.0.1:5433
