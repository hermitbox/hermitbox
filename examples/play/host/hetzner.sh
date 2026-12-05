#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Makes the playground's host on Hetzner Cloud with the hcloud CLI: a firewall that admits TCP 80,
# 443 and 22 alone, and a shared x86 server with 8 GB (room for several sandboxes), labelled, with host/cloud-init.yaml. Set
# HCLOUD_TOKEN, and PLAY_SSH_KEY to the name of an SSH key already in the project. PLAY_TYPE and
# PLAY_LOCATION overrule the server type and location.
set -eu
here=$(dirname "$0")
type=${PLAY_TYPE:-cx33}
location=${PLAY_LOCATION:-fsn1}

hcloud firewall create --name hermitbox-play --label hermitbox= --label demo=play
for port in 22 80 443; do
  hcloud firewall add-rule hermitbox-play --direction in --protocol tcp \
    --port "$port" --source-ips 0.0.0.0/0 --source-ips ::/0
done

hcloud server create --name hermitbox-play --type "$type" --image debian-12 \
  --location "$location" --ssh-key "$PLAY_SSH_KEY" --firewall hermitbox-play \
  --label hermitbox= --label demo=play \
  --user-data-from-file "$here/cloud-init.yaml"
echo "Point the API hostname's A record at the address above."
