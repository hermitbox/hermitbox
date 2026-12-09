# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by install.sh and start.sh. The sandbox's user has no line in the image's /etc/passwd,
# which initdb and PostgreSQL need: nss_wrapper gives it one, named postgres.
printf 'postgres:x:%s:%s:postgres:/data:/sbin/nologin\n' "$(id -u)" "$(id -g)" > /data/.passwd
printf 'postgres:x:%s:\n' "$(id -g)" > /data/.group
export LD_PRELOAD=/data/postgres/lib/libnss_wrapper.so
export NSS_WRAPPER_PASSWD=/data/.passwd NSS_WRAPPER_GROUP=/data/.group
