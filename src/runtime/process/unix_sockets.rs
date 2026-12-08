// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! Which Unix-socket isolation this host gives the process sandboxes it starts, as `features`
//! and the host probe (`hermitbox doctor`) say it. Where the kernel's Landlock has ABI 9, a
//! sandbox may connect only to sockets below its own directories (`scoped`). Below that, the
//! namespaced mode leaves the host's tree out of the sandbox's mount namespace except where its
//! policy reads (`masked`), and the plain mode has neither (`none`).
//!
//! Not for enforcing either: the agent's process policy and the namespace helper's arguments do.
use std::path::{Path, PathBuf};

use crate::capability::{Capability, State};

/// The host probe's name for it.
pub const CAPABILITY: &str = "process-unix-sockets";

/// The Unix-socket isolation a process sandbox started here gets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnixSockets {
    /// Landlock refuses connect(2) to a socket outside the sandbox's own directories.
    Scoped,
    /// The host's sockets aren't in the sandbox's mount namespace, except below what it reads.
    Masked,
    /// The sandbox can connect to every socket its user can.
    None,
}

impl UnixSockets {
    /// This host's, for a process tier whose namespaced mode is on or off.
    pub fn here(namespaced: bool) -> Self {
        Self::of(
            hermitbox_agent::process_capabilities::unix_socket_scope(),
            namespaced,
        )
    }

    fn of(scoped: bool, namespaced: bool) -> Self {
        match (scoped, namespaced) {
            (true, _) => Self::Scoped,
            (false, true) => Self::Masked,
            (false, false) => Self::None,
        }
    }

    /// The node feature that announces it.
    pub fn feature(self) -> &'static str {
        match self {
            Self::Scoped => "process-unix-sockets-scoped",
            Self::Masked => "process-unix-sockets-masked",
            Self::None => "process-unix-sockets-none",
        }
    }
}

/// Sockets whose clients control the host, at the paths their projects document as the default:
/// Docker, Podman and containerd's system services, LXD (snap and package), Incus and libvirt.
const HOST_CONTROL: &[(&str, &str)] = &[
    ("/var/run/docker.sock", "Docker"),
    ("/run/podman/podman.sock", "Podman"),
    ("/run/containerd/containerd.sock", "containerd"),
    ("/var/snap/lxd/common/lxd/unix.socket", "LXD"),
    ("/var/lib/lxd/unix.socket", "LXD"),
    ("/var/lib/incus/unix.socket", "Incus"),
    ("/run/libvirt/libvirt-sock", "libvirt"),
];

/// The sockets in `known` under `root` that this process's user, with its supplementary groups,
/// may connect to.
fn reachable(root: &Path, known: &[(&'static str, &'static str)]) -> Vec<(PathBuf, &'static str)> {
    use std::os::unix::fs::FileTypeExt;
    known
        .iter()
        .map(|(path, name)| (root.join(path.trim_start_matches('/')), *name))
        .filter(|(path, _)| {
            std::fs::symlink_metadata(path).is_ok_and(|info| info.file_type().is_socket())
                && rustix::fs::access(path.as_path(), rustix::fs::Access::WRITE_OK).is_ok()
        })
        .collect()
}

/// The probe's entry for `isolation`. `separate_users` is the uid pool's credential drop;
/// `abi` is the kernel's Landlock ABI; `namespaces` is what turns the namespaced mode on, where
/// it is off.
fn capability(
    isolation: UnixSockets,
    separate_users: bool,
    abi: Option<u32>,
    namespaces: Option<&str>,
    reachable: &[(PathBuf, &str)],
) -> Capability {
    const SCOPE: &str = "Use a kernel with Landlock ABI 9, which lets each sandbox connect only to \
                         sockets below its own directories";
    let landlock = abi.map_or("Landlock".to_string(), |abi| format!("Landlock ABI {abi}"));
    match isolation {
        UnixSockets::Scoped => Capability::on(
            "scoped: Landlock lets a process sandbox connect only to Unix sockets below its own \
             directories",
        ),
        UnixSockets::Masked => Capability::new(
            State::Off,
            format!(
                "masked: a sandbox's mount namespace holds no host socket outside /usr, /etc and \
                 its own directories; {landlock} doesn't confine connect(2)"
            ),
            SCOPE,
        ),
        UnixSockets::None => {
            let who = if separate_users {
                "open to every local user".to_string()
            } else if reachable.is_empty() {
                "this user can, its session bus included".to_string()
            } else {
                let named: Vec<String> = reachable
                    .iter()
                    .map(|(path, name)| format!("{} ({name})", path.display()))
                    .collect();
                format!(
                    "this user can, {} included, which {} this host",
                    named.join(" and "),
                    if named.len() == 1 {
                        "controls"
                    } else {
                        "control"
                    }
                )
            };
            let mut action = String::new();
            if !separate_users && !reachable.is_empty() {
                action.push_str(
                    "Take this user out of the groups that open those sockets, or run hermitbox \
                     as root so each sandbox has a user of its own. ",
                );
            }
            match namespaces {
                Some(namespaces) => action.push_str(&format!(
                    "To hide the host's sockets, turn on process-namespaces: {namespaces}. Or: \
                     {SCOPE}"
                )),
                None => action.push_str(SCOPE),
            }
            Capability::new(
                State::Off,
                format!(
                    "none: a sandbox can use any Unix socket {who}. {landlock} doesn't confine \
                     connect(2), and the sandbox shares the host's mount namespace"
                ),
                action,
            )
        }
    }
}

/// Adds this host's entry to a probe report that already holds the namespaced mode's and the
/// uid pool's.
pub(crate) fn insert(report: &mut crate::probe::Report) {
    let namespaced = report.on(super::NAMESPACES);
    let isolation = UnixSockets::here(namespaced);
    let separate_users = report.on("separate-users");
    // A root daemon's sandboxes run as pool users with no supplementary groups: what its own
    // user reaches is not theirs.
    let reachable = if separate_users || rustix::process::geteuid().is_root() {
        Vec::new()
    } else {
        reachable(Path::new("/"), HOST_CONTROL)
    };
    let namespaces = report
        .capabilities
        .get(super::NAMESPACES)
        .filter(|capability| capability.state != State::On)
        .map(|capability| capability.action.clone());
    report.capabilities.insert(
        CAPABILITY.into(),
        capability(
            isolation,
            separate_users,
            report.landlock_abi,
            namespaces.as_deref(),
            &reachable,
        ),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_kernels_scope_comes_first_then_the_namespaced_mode() {
        assert_eq!(UnixSockets::of(true, false), UnixSockets::Scoped);
        assert_eq!(UnixSockets::of(true, true), UnixSockets::Scoped);
        assert_eq!(UnixSockets::of(false, true), UnixSockets::Masked);
        assert_eq!(UnixSockets::of(false, false), UnixSockets::None);
        assert_eq!(
            UnixSockets::None.feature(),
            "process-unix-sockets-none",
            "each answer is announced, none included"
        );
    }

    #[test]
    fn only_scoped_is_on_and_each_other_answer_says_what_turns_on_more() {
        let scoped = capability(UnixSockets::Scoped, false, Some(9), None, &[]);
        assert_eq!(scoped.state, State::On);
        let masked = capability(UnixSockets::Masked, false, Some(7), None, &[]);
        assert_eq!(masked.state, State::Off);
        assert!(masked.evidence.starts_with("masked: "), "{masked:?}");
        assert!(masked.evidence.contains("Landlock ABI 7"), "{masked:?}");
        assert!(masked.action.contains("Landlock ABI 9"), "{masked:?}");
        let none = capability(
            UnixSockets::None,
            false,
            Some(7),
            Some("Allow unprivileged user namespaces on this host"),
            &[],
        );
        assert!(none.evidence.starts_with("none: "), "{none:?}");
        assert!(none.action.contains("process-namespaces"), "{none:?}");
        assert!(none.action.contains("Landlock ABI 9"), "{none:?}");
    }

    #[test]
    fn a_shared_user_in_a_group_that_controls_the_host_is_named_with_the_way_out() {
        let docker = [(PathBuf::from("/var/run/docker.sock"), "Docker")];
        let none = capability(UnixSockets::None, false, Some(7), None, &docker);
        assert!(
            none.evidence
                .starts_with("none: a sandbox can use any Unix socket this user can, /var/run/docker.sock (Docker) included, which controls this host."),
            "{none:?}"
        );
        assert!(none.action.contains("run hermitbox as root"), "{none:?}");
        let pooled = capability(UnixSockets::None, true, Some(7), None, &[]);
        assert!(
            pooled.evidence.contains("open to every local user"),
            "{pooled:?}"
        );
        assert!(!pooled.action.contains("groups"), "{pooled:?}");
    }

    #[test]
    fn a_control_socket_counts_only_where_this_user_may_connect_to_it() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("run")).unwrap();
        let socket = root.path().join("run/docker.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::fs::write(root.path().join("run/podman.sock"), "").unwrap();
        let known = [
            ("/run/docker.sock", "Docker"),
            ("/run/podman.sock", "Podman"),
            ("/run/absent.sock", "absent"),
        ];
        assert_eq!(reachable(root.path(), &known), [(socket.clone(), "Docker")]);
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o000)).unwrap();
        if !rustix::process::geteuid().is_root() {
            assert!(reachable(root.path(), &known).is_empty());
        }
    }
}
