// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Whether another account can write a path the daemon trusts: world write always counts, group
//! write counts unless the group is its owner's private group and the path has no extended ACL.
//! Debian and Ubuntu give every account its own group and a umask of 002, so a `~/.local` that any
//! tool created is 775 there; refusing it left an ordinary user's install with no isolation tier.
//! The rule is the one Debian's OpenSSH and the CLI's `up-paths.ts` use: the group is private when
//! it is the owner's primary group, no other account has it as its primary group, and it lists no
//! member but the owner, as `/etc/passwd` and `/etc/group` say. A group those files don't list
//! (from LDAP, say) is not private. With an extended ACL the group bits are the ACL's mask, which
//! named users and groups share, so group write is refused there whatever the group.
//!
//! Not for ownership checks, which each caller keeps, or for private directories (mode 0o077).

use std::os::fd::AsFd;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// The access ACL's extended attribute; a file with only the owner, group and other entries has none.
const ACCESS_ACL: &str = "system.posix_acl_access";

/// Whether `gid` is `uid`'s private group, by the two files' contents.
pub(crate) fn private_group(uid: u32, gid: u32, passwd: &str, group: &str) -> bool {
    let (uid, gid) = (uid.to_string(), gid.to_string());
    let accounts: Vec<Vec<&str>> = passwd
        .lines()
        .map(|line| line.split(':').collect())
        .collect();
    let Some(owner) = accounts
        .iter()
        .find(|fields| fields.get(2) == Some(&uid.as_str()))
    else {
        return false;
    };
    if owner.get(3) != Some(&gid.as_str()) {
        return false;
    }
    if accounts
        .iter()
        .any(|fields| fields.get(3) == Some(&gid.as_str()) && fields.get(2) != Some(&uid.as_str()))
    {
        return false;
    }
    // Every entry with this number counts: two names can share a GID, and each lends it to its members.
    let entries: Vec<Vec<&str>> = group
        .lines()
        .map(|line| line.split(':').collect::<Vec<_>>())
        .filter(|fields| fields.get(2) == Some(&gid.as_str()))
        .collect();
    !entries.is_empty()
        && entries.iter().all(|entry| {
            entry
                .get(3)
                .copied()
                .unwrap_or("")
                .split(',')
                .all(|member| member.is_empty() || Some(&member) == owner.first())
        })
}

/// Whether the owner's private group holds the group bits. The account files are read on each
/// call, so an account that joins the group is seen at the next check. Tests see none, so every
/// group write is refused whatever host or user runs them; this module's own tests give
/// `private_group` its files.
fn group_is_owners(metadata: &std::fs::Metadata) -> bool {
    if cfg!(test) {
        return false;
    }
    let read = |path| std::fs::read_to_string(path).unwrap_or_default();
    private_group(
        metadata.uid(),
        metadata.gid(),
        &read("/etc/passwd"),
        &read("/etc/group"),
    )
}

/// An extended ACL is present, or the answer is unknown. No ACL support on the filesystem means none.
fn extended_acl(query: rustix::io::Result<usize>) -> bool {
    !matches!(
        query,
        Err(rustix::io::Errno::NODATA | rustix::io::Errno::NOTSUP)
    )
}

fn writable(metadata: &std::fs::Metadata, acl: impl FnOnce() -> bool) -> bool {
    let mode = metadata.mode();
    if mode & 0o002 != 0 {
        return true;
    }
    if mode & 0o020 == 0 {
        return false;
    }
    acl() || !group_is_owners(metadata)
}

/// Whether an account other than the owner can write `path` (not followed if it is a link), whose
/// `symlink_metadata` is `metadata`.
pub(crate) fn path_writable_by_peers(path: &Path, metadata: &std::fs::Metadata) -> bool {
    writable(metadata, || {
        extended_acl(rustix::fs::lgetxattr_query(path, ACCESS_ACL))
    })
}

/// Whether an account other than the owner can write the open `file`, whose metadata is `metadata`.
pub(crate) fn file_writable_by_peers(file: impl AsFd, metadata: &std::fs::Metadata) -> bool {
    writable(metadata, || {
        extended_acl(rustix::fs::fgetxattr_query(file, ACCESS_ACL))
    })
}

#[cfg(test)]
mod tests {
    use super::{extended_acl, private_group};

    const PASSWD: &str = "root:x:0:0::/root:/bin/sh\nada:x:1000:1000::/home/ada:/bin/sh\nbob:x:1001:1001::/home/bob:/bin/sh\n";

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
        assert!(!private_group(
            1000,
            1000,
            PASSWD,
            "ada:x:1000:\nada-extra:x:1000:bob\n"
        ));
    }

    #[test]
    fn only_a_missing_acl_or_no_acl_support_counts_as_none() {
        assert!(!extended_acl(Err(rustix::io::Errno::NODATA)));
        assert!(!extended_acl(Err(rustix::io::Errno::NOTSUP)));
        assert!(extended_acl(Ok(44)));
        assert!(extended_acl(Err(rustix::io::Errno::ACCESS)));
    }
}
