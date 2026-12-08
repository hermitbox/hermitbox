// SPDX-License-Identifier: Apache-2.0
/**
 * Turns a freshly booted Alpine guest into Hermitbox Linux: its name, its
 * host name, its prompt, and the shell functions that call the page's
 * `hermitbox` host command (`app.js`). Runs once per fresh boot; a restored
 * machine already has it in its memory.
 *
 * Not for anything the guest keeps on a disk: the root is the image, read
 * only, with its changes in memory.
 */

/** The guest's setup, as one shell script; it prints the Alpine and kernel versions. */
const SCRIPT = String.raw`
set -e
cat > /etc/os-release <<'EOF'
NAME="Hermitbox Linux"
ID=hermitbox
ID_LIKE=alpine
PRETTY_NAME="Hermitbox Linux"
HOME_URL="https://hermitbox.dev/"
EOF
echo hermitbox > /etc/hostname
hostname hermitbox
cat > /etc/profile.d/zz-hermitbox.sh <<'EOF'
export PS1='\[\e[31m\]hermitbox\[\e[0m\]:\w\$ '
hbx() { hermitbox "$@" 2>/dev/null; }
sleep() { if [ $# -eq 0 ]; then hermitbox sleep 2>/dev/null; else command sleep "$@"; fi; }
help() { hermitbox help; }
about() { hermitbox about; }
snapshot() { hermitbox snapshot "$@" 2>/dev/null; }
snapshots() { hermitbox snapshots; }
rewind() { hermitbox rewind "$@" 2>/dev/null; }
fork() { hermitbox fork 2>/dev/null; }
share() { hermitbox share 2>/dev/null; }
EOF
: > /etc/motd
printf '%s %s\n' "$(cat /etc/alpine-release)" "$(uname -r)"
`

/** Sets the guest up; resolves with what the banner says about it. */
export async function setup(vm) {
  const result = await vm.exec('sh', ['-c', SCRIPT], { user: 'root' })
  if (result.exitCode !== 0) {
    throw new Error(`setting up the guest failed: ${result.stderr.trim()}`)
  }
  const [alpine = '?', kernel = '?'] = result.stdout.trim().split(/\s+/)
  return { alpine, kernel }
}
