// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Whether another account can write a path the daemon trusts: world write always counts, group
//! write counts unless the group is its owner's private group. Debian and Ubuntu give every
//! account its own group and a umask of 002, so a `~/.local` that any tool created is 775 there;
//! refusing it left an ordinary user's install with no isolation tier. The rule is the one
//! Debian's OpenSSH and the CLI's `up-paths.ts` use: the group is private when it is the owner's
//! primary group, no other account has it as its primary group, and it lists no member but the
//! owner, as `/etc/passwd` and `/etc/group` say. A group those files don't list (from LDAP, say)
//! is not private.
//!
//! Not for ownership checks, which each caller keeps, or for private directories (mode 0o077).

use std::os::unix::fs::MetadataExt;
use std::sync::OnceLock;

/// The account files, read once: they name accounts, which a running daemon doesn't see change.
/// Tests see none, so every group write is refused whatever host or user runs them; this module's
/// own tests give `private_group` its files.
fn accounts() -> &'static (String, String) {
    static FILES: OnceLock<(String, String)> = OnceLock::new();
    FILES.get_or_init(|| {
        let read = |path| if cfg!(test) { String::new() } else { std::fs::read_to_string(path).unwrap_or_default() };
        (read("/etc/passwd"), read("/etc/group"))
    })
}

/// Whether `gid` is `uid`'s private group, by the two files' contents.
pub(crate) fn private_group(uid: u32, gid: u32, passwd: &str, group: &str) -> bool {
    let (uid, gid) = (uid.to_string(), gid.to_string());
    let accounts: Vec<Vec<&str>> = passwd.lines().map(|line| line.split(':').collect()).collect();
    let Some(owner) = accounts.iter().find(|fields| fields.get(2) == Some(&uid.as_str())) else {
        return false;
    };
    if owner.get(3) != Some(&gid.as_str()) {
        return false;
    }
    if accounts.iter().any(|fields| fields.get(3) == Some(&gid.as_str()) && fields.get(2) != Some(&uid.as_str())) {
        return false;
    }
    let Some(entry) =
        group.lines().map(|line| line.split(':').collect::<Vec<_>>()).find(|f| f.get(2) == Some(&gid.as_str()))
    else {
        return false;
    };
    entry.get(3).copied().unwrap_or("").split(',').all(|member| member.is_empty() || Some(&member) == owner.first())
}

/// Whether an account other than the owner can write through `metadata`'s permission bits.
pub(crate) fn writable_by_peers(metadata: &std::fs::Metadata) -> bool {
    let mode = metadata.mode();
    if mode & 0o002 != 0 {
        return true;
    }
    if mode & 0o020 == 0 {
        return false;
    }
    let (passwd, group) = accounts();
    !private_group(metadata.uid(), metadata.gid(), passwd, group)
}

#[cfg(test)]
mod tests {
    use super::private_group;

    const PASSWD: &str =
        "root:x:0:0::/root:/bin/sh\nada:x:1000:1000::/home/ada:/bin/sh\nbob:x:1001:1001::/home/bob:/bin/sh\n";

    #[test]
    fn a_group_with_only_its_owner_is_private() {
        assert!(private_group(1000, 1000, PASSWD, "ada:x:1000:\n"));
        assert!(private_group(1000, 1000, PASSWD, "ada:x:1000:ada\n"));
    }

    #[test]
    fn another_member_another_account_or_no_entry_is_not_private() {
        assert!(!private_group(1000, 1000, PASSWD, "ada:x:1000:bob\n"));
        let shared = format!("{PASSWD}eve:x:1002:1000::/:/bin/sh\n");
        assert!(!private_group(1000, 1000, &shared, "ada:x:1000:\n"));
        assert!(!private_group(1000, 1000, PASSWD, ""));
        assert!(!private_group(1000, 1001, PASSWD, "bob:x:1001:\n"));
        assert!(!private_group(1003, 1003, PASSWD, "carl:x:1003:\n"));
    }
}
