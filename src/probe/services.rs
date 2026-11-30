// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! Read-only service discovery. A socket's presence never establishes that its engine works;
//! successful engine info is required. Failed privileged firewall inspection remains unknown.
use super::{Capability, Report, State};
use std::{path::PathBuf, process::Command, time::Duration};

pub(super) async fn read(report: &mut Report) {
    report
        .capabilities
        .insert("host-firewall".into(), firewall());
    let uid = rustix::process::geteuid().as_raw();
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{uid}")));
    for (name, path) in [
        ("systemd", PathBuf::from("/run/systemd/system")),
        ("user-session", runtime.join("systemd/private")),
        (
            "linger",
            PathBuf::from(format!("/var/lib/systemd/linger/{}", username(uid))),
        ),
    ] {
        let capability = if name == "user-session" {
            user_session(&path).await
        } else {
            match path.try_exists() {
                Ok(true) => Capability::on(format!("{} exists", path.display())),
                Ok(false) => Capability::new(
                    State::Off,
                    format!("{} is absent", path.display()),
                    if name == "linger" {
                        "Run loginctl enable-linger for this user"
                    } else {
                        "Start a systemd user session"
                    },
                ),
                Err(error) => Capability::error(error, "Check the user's systemd session"),
            }
        };
        report.capabilities.insert(name.into(), capability);
    }
    let mut selected = false;
    for (name, socket) in crate::runtime::engine::candidates() {
        crate::capability::probe_phase(name);
        let result = crate::runtime::engine::inspect(&socket).await;
        let capability = match result {
            Ok(info) => {
                if !selected {
                    report.capabilities.insert(
                        "engine-selected".into(),
                        Capability::on(socket.display().to_string()),
                    );
                    report
                        .capabilities
                        .insert("engine-gvisor".into(), gvisor(&info));
                    report.capabilities.insert(
                        "engine-container-policy".into(),
                        match &info.container_policy_problem {
                            Some(problem) => Capability::new(
                                State::Off,
                                problem,
                                "Select a supported Docker engine with docker.socket",
                            ),
                            None => {
                                Capability::on("The engine supports the container bridge policy")
                            }
                        },
                    );
                    for (name, on, evidence, action) in [
                        (
                            "engine-memory-limit",
                            info.memory_limit,
                            "memory controller enforcement",
                            "Delegate the memory controller on cgroup v2",
                        ),
                        (
                            "engine-cpu-limit",
                            info.cpu_limit,
                            "CPU controller enforcement",
                            "Delegate the cpu controller on cgroup v2",
                        ),
                        (
                            "engine-memory-sleep",
                            !info.rootless && info.memory_limit,
                            "rootful freezer prerequisite",
                            "Use a rootful engine with its freezer; sleep stops to disk otherwise",
                        ),
                    ] {
                        report.capabilities.insert(
                            name.into(),
                            if on {
                                Capability::on(evidence)
                            } else {
                                Capability::new(State::Off, evidence, action)
                            },
                        );
                    }
                    selected = true;
                }
                Capability::on(format!(
                    "{} answered info: version {}; cgroup {}; driver {}; storage {}; security {}",
                    socket.display(),
                    info.version.as_deref().unwrap_or("unknown"),
                    info.cgroup_version.as_deref().unwrap_or("unknown"),
                    info.cgroup_driver.as_deref().unwrap_or("unknown"),
                    info.storage_driver.as_deref().unwrap_or("unknown"),
                    info.security_options.join(", ")
                ))
            }
            Err(error) => {
                let said = error.to_string();
                Capability::new(
                    socket_state(&socket),
                    // The socket's path, once: "Socket not found: <path>" already names it.
                    if said.contains(&socket.display().to_string()) {
                        said
                    } else {
                        format!("{}: {said}", socket.display())
                    },
                    engine_action(&socket),
                )
            }
        };
        report.capabilities.insert(name.into(), capability);
    }
}

/// Whether the selected engine can serve the gvisor tier, from its own runtime list.
fn gvisor(info: &crate::runtime::RuntimeInfo) -> Capability {
    match crate::runtime::docker::gvisor_problem(info) {
        Some(problem) => Capability::new(
            State::Off,
            problem,
            "Run the server preset, or install gVisor's runsc and register it with runsc install",
        ),
        None => Capability::on(format!(
            "The engine has the {} runtime registered",
            crate::runtime::docker::GVISOR_RUNTIME
        )),
    }
}

/// What would let this user use the engine at `socket`: its group, when the socket is there but
/// refuses this user, as Docker's root:docker 0660 socket does.
fn engine_action(socket: &std::path::Path) -> String {
    use rustix::fs::{Access, access};
    use std::os::unix::fs::MetadataExt;
    match std::fs::metadata(socket) {
        Ok(info) if access(socket, Access::READ_OK | Access::WRITE_OK).is_err() => format!(
            "This user can't open {} (mode {:o}, group {}): add it to that group and log in \
             again, or run rootless Docker or Podman as this user",
            socket.display(),
            info.mode() & 0o777,
            group_name(info.gid())
        ),
        Ok(_) => format!(
            "Start the engine that serves {}, or run rootless Docker or Podman as this user",
            socket.display()
        ),
        Err(_) => "Start a Docker-compatible engine: rootless Docker or Podman as this user, or \
                   Docker as root with the server preset"
            .into(),
    }
}

fn group_name(gid: u32) -> String {
    std::fs::read_to_string("/etc/group")
        .unwrap_or_default()
        .lines()
        .find_map(|line| {
            let fields = line.split(':').collect::<Vec<_>>();
            (fields.get(2)?.parse::<u32>().ok()? == gid).then(|| fields[0].to_owned())
        })
        .unwrap_or_else(|| gid.to_string())
}

fn socket_state(socket: &std::path::Path) -> State {
    match socket.try_exists() {
        Ok(false) => State::Off,
        _ => State::Unknown,
    }
}

async fn user_session(path: &std::path::Path) -> Capability {
    match tokio::time::timeout(
        Duration::from_secs(2),
        tokio::net::UnixStream::connect(path),
    )
    .await
    {
        Ok(Ok(_)) => Capability::on(format!("{} accepted a connection", path.display())),
        // The socket's own path in the evidence: "/run/user/1000/systemd/private: No such file…".
        Ok(Err(error)) => Capability::error(
            std::io::Error::new(error.kind(), format!("{}: {error}", path.display())),
            "Start a systemd user session",
        ),
        Err(_) => Capability::new(
            State::Unknown,
            "User session socket did not answer",
            "Start a systemd user session",
        ),
    }
}

fn username(uid: u32) -> String {
    std::fs::read_to_string("/etc/passwd")
        .unwrap_or_default()
        .lines()
        .find_map(|line| {
            let fields = line.split(':').collect::<Vec<_>>();
            (fields.get(2)?.parse::<u32>().ok()? == uid).then(|| fields[0].to_owned())
        })
        .unwrap_or_else(|| uid.to_string())
}

pub(crate) fn firewall() -> Capability {
    crate::capability::probe_phase("nft");
    let result = Command::new("nft").args(["-j", "list", "tables"]).output();
    match result {
        Ok(output) if output.status.success() => {
            let parsed: Result<serde_json::Value, _> = serde_json::from_slice(&output.stdout);
            let loaded = parsed
                .ok()
                .and_then(|value| value["nftables"].as_array().cloned())
                .map(|items| {
                    items.iter().any(|item| {
                        item["table"]["name"] == crate::isolation::TABLE
                            && item["table"]["family"] == "inet"
                    })
                });
            match loaded {
                Some(true) => Capability::on(format!(
                    "nft queried table inet {}",
                    crate::isolation::TABLE
                )),
                Some(false) => Capability::new(
                    State::Off,
                    "nft listed tables and the hermitbox table is absent",
                    "Run hermitboxd isolate as root",
                ),
                None => Capability::new(
                    State::Unknown,
                    "nft returned an invalid table document",
                    "Check nftables and its JSON output",
                ),
            }
        }
        Ok(output) => Capability::new(
            State::Unknown,
            String::from_utf8_lossy(&output.stderr).trim(),
            "Run hermitboxd isolate as root and permit read-only firewall inspection",
        ),
        Err(error) => {
            Capability::error(error, "Install nftables and run hermitboxd isolate as root")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn inaccessible_paths_and_dead_session_sockets_are_not_absence() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("session");
        assert_eq!(socket_state(&path), State::Off);
        assert_eq!(user_session(&path).await.state, State::Off);
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        assert_eq!(user_session(&path).await.state, State::On);
        drop(listener);
        assert_eq!(user_session(&path).await.state, State::Unknown);
        // A dead session socket's evidence names it.
        assert!(
            user_session(&path)
                .await
                .evidence
                .contains(&path.display().to_string())
        );
        let cycle = root.path().join("cycle");
        std::os::unix::fs::symlink(&cycle, &cycle).unwrap();
        assert_eq!(socket_state(&cycle), State::Unknown);
    }

    #[test]
    fn a_socket_that_refuses_this_user_names_its_group() {
        use std::os::unix::fs::PermissionsExt;
        // Root opens any socket, so only an ordinary user sees the refusal.
        if rustix::process::geteuid().is_root() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let socket = root.path().join("docker.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o000)).unwrap();
        let gid = rustix::process::getegid().as_raw();
        let action = engine_action(&socket);
        assert!(action.contains("can't open"), "{action}");
        assert!(action.contains(&group_name(gid)), "{action}");
        assert!(
            engine_action(&root.path().join("absent.sock")).contains("rootless"),
            "an absent socket names what to start"
        );
    }
}
