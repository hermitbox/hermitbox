/**
 * The guest's own files, laid over unkernel's base system at boot.
 *
 * Linux unpacks an initramfs made of several cpio archives one after the
 * other, later files replacing earlier ones. So the box boots the kernel's
 * bundled initramfs with one small archive appended: a profile with
 * Hermitbox's prompt, the machine's host name, and the base system's
 * start-up script without its two notes about distro images. No program of
 * unkernel's is changed; only these three text files are replaced.
 */

const encoder = new TextEncoder()

/** The base system's sysinit (initramfs /kw/lib/sysinit) without its two echo lines. */
const SYSINIT = `#!/bin/busybox sh
/usr/lib/kw/rc
mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs /tmp
/usr/lib/kw/net background
hostname -F /etc/hostname
/usr/lib/kw/welcome
exit 0
`

/** The base system's /etc/profile, with Hermitbox's prompt. */
const PROFILE = `export PATH=/run/kw/bin:/usr/sbin:/usr/bin:/sbin:/bin
export HOME=/root
case $TERM in linux | vt102 | "") export TERM=xterm-256color ;; esac
[ "$PWD" = / ] && cd /root
PS1='\\[\\033[31m\\]hermitbox\\[\\033[0m\\] \\h:\\w# '
`

/** One newc cpio entry (the format the kernel reads): a regular file. */
function entry(name: string, data: Uint8Array, mode: number): Uint8Array {
  const path = encoder.encode(`${name}\0`)
  const hex = (n: number) => n.toString(16).padStart(8, '0')
  const fields = [
    1, // inode
    0o100000 | mode,
    0, // uid
    0, // gid
    1, // links
    0, // mtime
    data.length,
    0,
    0,
    0,
    0, // device numbers
    path.length,
    0, // check
  ]
  const header = encoder.encode(`070701${fields.map(hex).join('')}`)
  const pad = (n: number) => (4 - (n % 4)) % 4
  const size =
    header.length +
    path.length +
    pad(header.length + path.length) +
    data.length +
    pad(data.length)
  const out = new Uint8Array(size)
  out.set(header)
  out.set(path, header.length)
  out.set(data, header.length + path.length + pad(header.length + path.length))
  return out
}

/** The archive that ends a cpio stream. */
function trailer(): Uint8Array {
  return entry('TRAILER!!!', new Uint8Array(0), 0)
}

/** The bundled initramfs with the box's own files appended. */
export function initramfs(bundled: Uint8Array, hostname: string): Uint8Array {
  const safe = hostname.replace(/[^a-z0-9-]/g, '').slice(0, 63) || 'box'
  const parts = [
    entry('etc/profile', encoder.encode(PROFILE), 0o644),
    entry('etc/hostname', encoder.encode(`${safe}\n`), 0o644),
    entry('kw/lib/sysinit', encoder.encode(SYSINIT), 0o755),
    trailer(),
  ]
  const total = parts.reduce((n, p) => n + p.length, bundled.length)
  const out = new Uint8Array(total)
  out.set(bundled)
  let at = bundled.length
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
