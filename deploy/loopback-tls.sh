#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by CI fixtures on disposable hosted runners. hermitbox_loopback_tls makes a one-day CA,
# adds it to the system store, and serves one directory of preview release assets over
# certificate-verified HTTPS on 127.0.0.1:9877, where the preview descriptors point. It sets
# hermitbox_loopback_tls_pid to the server's PID. No product install changes host trust; only CI does.
hermitbox_loopback_tls_certs() {
  local trust=$1
  mkdir -m 700 "$trust"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-384 -noenc -days 1 -subj '/CN=Hermitbox CI installed tools CA' \
    -keyout "$trust/ca.key" -out "$trust/ca.crt" > "$trust/openssl.log" 2>&1
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-384 -noenc -subj '/CN=127.0.0.1' \
    -keyout "$trust/server.key" -out "$trust/server.csr" >> "$trust/openssl.log" 2>&1
  printf '%s\n' 'subjectAltName=IP:127.0.0.1' 'extendedKeyUsage=serverAuth' > "$trust/extensions"
  openssl x509 -req -in "$trust/server.csr" -CA "$trust/ca.crt" \
    -CAkey "$trust/ca.key" -CAcreateserial -days 1 -extfile "$trust/extensions" \
    -out "$trust/server.crt" >> "$trust/openssl.log" 2>&1
  sudo install -m 644 "$trust/ca.crt" /usr/local/share/ca-certificates/hermitbox-ci-installed-tools.crt
  sudo update-ca-certificates
}
hermitbox_loopback_tls() {
  local directory=$1 trust=$2 log=$3
  hermitbox_loopback_tls_certs "$trust"
  python3 deploy/tool-artifact-server.py --directory "$directory" \
    --certificate "$trust/server.crt" --key "$trust/server.key" > "$log" 2>&1 &
  # shellcheck disable=SC2034 # the script that sourced this one reads it
  hermitbox_loopback_tls_pid=$!
}
