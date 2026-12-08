// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! The arguments the node gives the unmodified bubblewrap that starts a process supervisor in
//! namespaces of its own (hermitboxd's runtime/process/namespaces.rs): here so the agent's own
//! acceptance starts its tools exactly as a node would. Not for the browser's nested helper,
//! whose arguments are its own (process_tools/browser.rs).
//!
//! The sandbox sees the host's tree only where its Landlock policy reads from it (`/usr`, `/etc`
//! and the rest of [`crate::process_policy::READ`]), plus its own directories: every other
//! directory at the top of the host's tree is an empty tmpfs. Landlock below ABI 9 doesn't
//! govern connect(2) to a pathname Unix socket, so this is what keeps the host's sockets under
//! `/run`, `/var` and home directories out of reach of a sandbox that shares its user.
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::process_tool_policy::Policy;

/// bubblewrap beside the agent executable; its one library is `../lib` from it (its RPATH).
pub const HELPER: &str = "namespaces/bin/bwrap";

/// Top-level directories a namespaced sandbox keeps from the host besides those its policy reads
/// below: the kernel's own `/sys`, and the `/dev`, `/proc` and `/tmp` it gets new ones of.
const KEPT_TOP: &[&str] = &["sys", "dev", "proc", "tmp"];

/// What one tmpfs over a masked directory may hold: only the mount points bubblewrap makes in it.
const MASK_BYTES: u64 = 1 << 20;

/// What a namespaced sandbox keeps of the host's tree, read from the host as a launch starts.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HostView {
    /// Top-level directories replaced by an empty tmpfs.
    pub masked: Vec<PathBuf>,
    /// What the policy reads that lies in a masked directory, bound back read-only: the
    /// directory holding `/etc/resolv.conf`'s target, for one, so name lookups keep working and
    /// see the host's changes to it.
    pub reopened: Vec<PathBuf>,
}

impl HostView {
    /// This host's view.
    pub fn here() -> Self {
        Self::of(Path::new("/"), crate::process_policy::READ)
    }

    /// The view of the tree at `root` for a policy reading `read` (absolute paths in that tree).
    pub fn of(root: &Path, read: &[&str]) -> Self {
        let kept: Vec<&str> = read
            .iter()
            .filter_map(|path| top(Path::new(path)))
            .chain(KEPT_TOP.iter().copied())
            .collect();
        let mut masked: Vec<PathBuf> = std::fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            // A link at the top (`/bin` to `usr/bin`) leads into what is kept or masked already.
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| !kept.contains(&name.as_str()))
            .map(|name| Path::new("/").join(name))
            .collect();
        masked.sort();
        let mut reopened = Vec::new();
        for path in read {
            let Ok(target) = std::fs::canonicalize(root.join(path.trim_start_matches('/'))) else {
                continue;
            };
            let Ok(inside) = target.strip_prefix(root) else {
                continue;
            };
            let target = Path::new("/").join(inside);
            let Some(mask) = masked.iter().find(|mask| target.starts_with(mask)) else {
                continue;
            };
            // Its directory, so a file replaced by a rename stays current; never the mask itself.
            let keep = match target.parent() {
                Some(parent) if parent != mask => parent.to_path_buf(),
                _ => target.clone(),
            };
            if !reopened.contains(&keep) {
                reopened.push(keep);
            }
        }
        Self { masked, reopened }
    }
}

/// The top-level directory name of an absolute path.
fn top(path: &Path) -> Option<&str> {
    path.components().nth(1)?.as_os_str().to_str()
}

/// bubblewrap's arguments for one supervisor, up to and including `--`. The private `/tmp` holds
/// at most `tmp_bytes`, which must not be 0 (tmpfs(5) takes 0 as no limit). `kept` are the paths
/// the sandbox needs that may lie under `/tmp`, which the private one would otherwise hide:
/// its agent executable read-only and its tool directory writable. `view` is the host's tree as
/// [`HostView::here`] reads it.
pub fn arguments(
    view: &HostView,
    data: &Path,
    private_network: bool,
    tmp_bytes: u64,
    kept: &[(&Path, bool)],
) -> Vec<OsString> {
    assert!(
        tmp_bytes > 0,
        "a private /tmp of 0 bytes would have no limit"
    );
    let mut arguments: Vec<OsString> = ["--unshare-user", "--unshare-pid", "--unshare-ipc"]
        .map(Into::into)
        .into();
    if private_network {
        arguments.push("--unshare-net".into());
    }
    // The host's tree under Landlock, with /proc, /dev and /tmp new and the rest masked below.
    for argument in [
        "--as-pid-1",
        "--cap-drop",
        "ALL",
        "--bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
    ] {
        arguments.push(argument.into());
    }
    // bubblewrap's --size applies to the --tmpfs after it.
    arguments.extend([
        "--size".into(),
        tmp_bytes.to_string().into(),
        "--tmpfs".into(),
        "/tmp".into(),
    ]);
    for masked in &view.masked {
        arguments.extend([
            "--size".into(),
            MASK_BYTES.to_string().into(),
            "--tmpfs".into(),
            masked.into(),
        ]);
    }
    for reopened in &view.reopened {
        arguments.extend(["--ro-bind-try".into(), reopened.into(), reopened.into()]);
    }
    arguments.extend(["--bind".into(), data.into(), data.into()]);
    // A tool path appears only once a tool is first asked for; until then there is none to keep.
    for (path, writable) in kept {
        arguments.push(
            if *writable {
                "--bind-try"
            } else {
                "--ro-bind-try"
            }
            .into(),
        );
        arguments.push(path.into());
        arguments.push(path.into());
    }
    arguments.extend(["--chdir".into(), data.into(), "--".into()]);
    arguments
}

/// Keep the cache's parent, which also contains this UID's downloads and scratch. The node may
/// use a protected host artifact cache with UID directories below that same tool root; their
/// DAC permissions stay in force. Older per-UID caches keep all three paths as siblings, in one
/// writable mount so acquisition can rename atomically. Landlock grants only cache reads and
/// this sandbox's scratch writes, including when the mount keeps the wider host tool root.
pub fn tool_directory(tools: &Policy) -> (&Path, bool) {
    (tools.cache.parent().unwrap_or(tools.cache.as_path()), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_the_policy_reads_and_the_kernels_own_trees_stay_from_the_host() {
        let root = tempfile::tempdir().unwrap();
        let at = |path: &str| root.path().join(path);
        for directory in [
            "usr/bin",
            "etc",
            "sys",
            "dev",
            "proc",
            "tmp",
            "run/systemd/resolve",
            "run/user/1000",
            "var/snap/lxd/common/lxd",
            "home/someone",
            "opt",
        ] {
            std::fs::create_dir_all(at(directory)).unwrap();
        }
        std::fs::write(
            at("run/systemd/resolve/stub-resolv.conf"),
            "nameserver 127.0.0.53\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(
            "../run/systemd/resolve/stub-resolv.conf",
            at("etc/resolv.conf"),
        )
        .unwrap();
        std::fs::write(at("etc/passwd"), "").unwrap();
        std::os::unix::fs::symlink("usr/bin", at("bin")).unwrap();
        let view = HostView::of(root.path(), crate::process_policy::READ);
        assert_eq!(
            view.masked,
            [
                PathBuf::from("/home"),
                "/opt".into(),
                "/run".into(),
                "/var".into()
            ]
        );
        assert_eq!(view.reopened, [PathBuf::from("/run/systemd/resolve")]);
        let data = Path::new("/home/someone/.local/share/hermitbox/data/one");
        let text: Vec<String> = arguments(&view, data, false, 1 << 20, &[])
            .iter()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        let position = |window: &[&str]| {
            text.windows(window.len())
                .position(|found| found == window)
                .unwrap_or_else(|| panic!("{window:?}: {text:?}"))
        };
        let run = position(&["--tmpfs", "/run"]);
        let home = position(&["--tmpfs", "/home"]);
        let resolver = position(&[
            "--ro-bind-try",
            "/run/systemd/resolve",
            "/run/systemd/resolve",
        ]);
        let own = position(&["--bind", data.to_str().unwrap(), data.to_str().unwrap()]);
        assert!(run < resolver && home < own, "{text:?}");
        assert_eq!(
            text[run - 2..run],
            ["--size", MASK_BYTES.to_string().as_str()]
        );
    }

    #[test]
    fn a_resolver_file_directly_in_a_masked_directory_is_bound_alone() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("etc")).unwrap();
        std::fs::create_dir_all(root.path().join("run")).unwrap();
        std::fs::write(root.path().join("run/resolv.conf"), "").unwrap();
        std::os::unix::fs::symlink("/run/resolv.conf", root.path().join("etc/resolv.conf"))
            .unwrap();
        // An absolute link resolves on the real host, outside this tree, and is left as it is.
        let view = HostView::of(root.path(), &["/etc/resolv.conf"]);
        assert_eq!(view.masked, [PathBuf::from("/run")]);
        assert!(!view.reopened.contains(&"/run".into()));
        std::fs::remove_file(root.path().join("etc/resolv.conf")).unwrap();
        std::os::unix::fs::symlink("../run/resolv.conf", root.path().join("etc/resolv.conf"))
            .unwrap();
        let view = HostView::of(root.path(), &["/etc/resolv.conf"]);
        assert_eq!(view.reopened, [PathBuf::from("/run/resolv.conf")]);
    }
}
