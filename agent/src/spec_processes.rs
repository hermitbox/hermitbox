// SPDX-License-Identifier: AGPL-3.0-only
//! The processes a workload's spec names besides its entrypoint (`processes`), started by the
//! bootstrap on every boot, wake, restart, fork, move and restore, and started again when one
//! ends. The node passes them as one bootstrap argument (`--processes`, JSON), so each boot reads
//! the spec it was given; files a process needs live in the sandbox's own storage, which moves
//! with it. A process may name the port it listens on (`readyPort`): the entrypoint and the
//! spec's other processes then start once it accepts connections on 127.0.0.1, so one that
//! connects at startup finds it there. Not for commands a client runs (`process.rs`) or for the
//! entrypoint.
#[cfg(feature = "server")]
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[cfg(feature = "server")]
use crate::process::{Command, Start};

/// What `--processes` takes, announced as `processesVersion` in the bootstrap probe.
pub const VERSION: u16 = READY_VERSION;
/// The first version: named commands, started on every boot.
pub const FIRST_VERSION: u16 = 1;
/// A process's `readyPort`, waited on before the entrypoint and the other processes start.
pub const READY_VERSION: u16 = 2;
/// The longest the rest waits for a `readyPort`; past it they start anyway, and the logbook
/// says which process wasn't listening.
pub const READY_WAIT: Duration = Duration::from_secs(30);
#[cfg(feature = "server")]
const READY_POLL: Duration = Duration::from_millis(25);
/// The bootstrap argument that carries them.
pub const ARGUMENT: &str = "processes";
/// The most a spec names, and the longest a name is; the node refuses more before it boots.
pub const MAX_PROCESSES: usize = 8;
pub const MAX_NAME_BYTES: usize = 32;
/// The refusal when a tier's agent predates `FIRST_VERSION`.
pub const UNSUPPORTED: &str =
    "processes: this tier's hermitbox agent predates spec processes; update hermitbox on this host";
/// The refusal when a tier's agent predates `READY_VERSION`.
pub const READY_UNSUPPORTED: &str = "processes: this tier's hermitbox agent predates a process's readyPort; update hermitbox on this host";
/// A process that ends is started again after this, doubling to `MAX_BACKOFF` while it keeps
/// ending quickly; one that ran `STEADY` or longer starts again at `FIRST_BACKOFF`.
const FIRST_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const STEADY: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpecProcess {
    /// Names it in the agent's process list and its keys: lowercase letters, digits and dashes.
    pub name: String,
    pub command: Vec<String>,
    /// The TCP port it listens on, on 127.0.0.1, once it is ready.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_port: Option<u16>,
}

/// The processes `--processes` names, or why it can't be read. The node validated them; this
/// refuses what no node would send rather than start part of a list.
pub fn parse(argument: &str) -> Result<Vec<SpecProcess>, &'static str> {
    let processes: Vec<SpecProcess> =
        serde_json::from_str(argument).map_err(|_| "Spec processes are not valid JSON")?;
    if processes.len() > MAX_PROCESSES {
        return Err("Too many spec processes");
    }
    let mut names = std::collections::BTreeSet::new();
    for process in &processes {
        let named = !process.name.is_empty()
            && process.name.len() <= MAX_NAME_BYTES
            && process
                .name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !named || !names.insert(process.name.clone()) || process.command.is_empty() {
            return Err("Spec processes need unique names and a command");
        }
        if process.ready_port == Some(0) {
            return Err("A spec process's readyPort is a port from 1");
        }
    }
    Ok(processes)
}

/// The wait before starting a process again, from how long its last run lasted.
pub fn backoff(previous: Duration, ran: Duration) -> Duration {
    if ran >= STEADY {
        FIRST_BACKOFF
    } else {
        (previous * 2).clamp(FIRST_BACKOFF, MAX_BACKOFF)
    }
}

/// Waits until each process's `readyPort` accepts a connection on 127.0.0.1, for at most `wait`
/// in all. A process still not listening when the time is up is passed to `late`, and the wait
/// goes on to the next without waiting again: the rest starts, and meets the failure itself.
#[cfg(feature = "server")]
pub async fn wait_ready(
    processes: &[SpecProcess],
    wait: Duration,
    mut late: impl FnMut(&SpecProcess, u16),
) {
    let deadline = tokio::time::Instant::now() + wait;
    for process in processes {
        let Some(port) = process.ready_port else {
            continue;
        };
        loop {
            let address = (std::net::Ipv4Addr::LOCALHOST, port);
            // A connect that hangs (a listener whose backlog is full) is bounded too: past the
            // deadline it counts as not listening.
            let connect = tokio::net::TcpStream::connect(address);
            if let Ok(Ok(_)) = tokio::time::timeout_at(deadline, connect).await {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                late(process, port);
                break;
            }
            tokio::time::sleep(READY_POLL).await;
        }
    }
}

/// The logbook's line for a process that wasn't listening when the rest started.
pub fn not_ready(process: &SpecProcess, port: u16) -> String {
    format!(
        "spec process {} is not listening on 127.0.0.1:{port} after {}s; starting the entrypoint and the other processes anyway\n",
        process.name,
        READY_WAIT.as_secs()
    )
}

/// Starts each process in `cwd` (the sandbox's storage) with the workload's environment, and starts it again whenever it
/// ends, until the supervisor stops admitting processes (the sandbox is stopping).
#[cfg(feature = "server")]
pub fn supervise(
    agent: &Arc<crate::server::Agent>,
    processes: Vec<SpecProcess>,
    cwd: &str,
) -> Vec<tokio::task::JoinHandle<()>> {
    processes
        .into_iter()
        .map(|process| {
            let agent = agent.clone();
            let cwd = cwd.to_owned();
            tokio::spawn(async move {
                let mut wait = Duration::ZERO;
                // Why the process last failed to start, logged once: a retry that fails the
                // same way adds nothing to the sandbox's logs.
                let mut failed: Option<String> = None;
                for run in 0u64.. {
                    let start = Start {
                        command: Command::Argv(process.command.clone()),
                        env: Default::default(),
                        cwd: Some(cwd.clone()),
                        stdin: false,
                        pty: false,
                        cols: None,
                        rows: None,
                        timeout: None,
                    };
                    // A key per run: an ended run keeps its key for a while, and the next run is
                    // a new process, not that one again.
                    let key = format!("process:{}:{run}", process.name);
                    let started = tokio::time::Instant::now();
                    // An application's output, like an exec's: in the sandbox's logbook.
                    match agent.start_application(start, &key, None).await {
                        Ok(running) => {
                            failed = None;
                            running.wait().await;
                        }
                        // The supervisor is stopping: the sandbox is going down.
                        Err(_) if agent.processes.is_closed() => return,
                        Err(error) => {
                            let problem = format!(
                                "spec process {} could not start: {error}; trying again\n",
                                process.name
                            );
                            if failed.as_deref() != Some(problem.as_str()) {
                                agent.logs.append(
                                    &format!("process:{}", process.name),
                                    crate::logbook::LogStream::Stderr,
                                    &problem,
                                );
                                failed = Some(problem);
                            }
                        }
                    }
                    wait = backoff(wait, started.elapsed());
                    tokio::time::sleep(wait).await;
                }
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_of_named_commands_parses() {
        let parsed = parse(r#"[{"name":"pg-bridge","command":["bun","/data/b.mjs"]}]"#).unwrap();
        assert_eq!(
            parsed,
            vec![SpecProcess {
                name: "pg-bridge".into(),
                command: vec!["bun".into(), "/data/b.mjs".into()],
                ready_port: None,
            }]
        );
        assert_eq!(parse("[]").unwrap(), vec![]);
        let ready = parse(r#"[{"name":"db","command":["x"],"readyPort":5432}]"#).unwrap();
        assert_eq!(ready[0].ready_port, Some(5432));
    }

    #[test]
    fn what_no_node_sends_is_refused_whole() {
        for bad in [
            "{}",
            r#"[{"name":"","command":["x"]}]"#,
            r#"[{"name":"Up","command":["x"]}]"#,
            r#"[{"name":"a","command":[]}]"#,
            r#"[{"name":"a","command":["x"]},{"name":"a","command":["y"]}]"#,
            r#"[{"name":"a","command":["x"],"files":[]}]"#,
            r#"[{"name":"a","command":["x"],"readyPort":0}]"#,
            r#"[{"name":"a","command":["x"],"readyPort":70000}]"#,
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        let many = (0..=MAX_PROCESSES)
            .map(|i| format!(r#"{{"name":"p{i}","command":["x"]}}"#))
            .collect::<Vec<_>>()
            .join(",");
        assert!(parse(&format!("[{many}]")).is_err());
    }

    #[test]
    fn a_process_that_keeps_ending_waits_longer_and_a_steady_one_starts_over() {
        let quick = Duration::from_millis(10);
        let mut wait = Duration::ZERO;
        let mut seen = vec![];
        for _ in 0..7 {
            wait = backoff(wait, quick);
            seen.push(wait.as_secs());
        }
        assert_eq!(seen, vec![1, 2, 4, 8, 16, 30, 30]);
        assert_eq!(backoff(MAX_BACKOFF, STEADY), FIRST_BACKOFF);
    }

    fn named(name: &str, ready_port: Option<u16>) -> SpecProcess {
        SpecProcess {
            name: name.into(),
            command: vec!["x".into()],
            ready_port,
        }
    }

    #[cfg(feature = "server")]
    #[tokio::test]
    async fn the_rest_waits_for_a_ready_port_and_goes_on_when_the_time_is_up() {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let open = listener.local_addr().unwrap().port();
        let closed = {
            let gone = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
            gone.local_addr().unwrap().port()
        };
        let mut late = vec![];
        let started = std::time::Instant::now();
        wait_ready(
            &[named("db", Some(open)), named("web", None)],
            Duration::from_secs(5),
            |process, port| late.push((process.name.clone(), port)),
        )
        .await;
        assert!(late.is_empty());
        assert!(started.elapsed() < Duration::from_secs(1));
        wait_ready(
            &[named("db", Some(closed)), named("cache", Some(closed))],
            Duration::from_millis(400),
            |process, port| late.push((process.name.clone(), port)),
        )
        .await;
        // Both are named, and the second doesn't wait a second time.
        assert_eq!(late, vec![("db".into(), closed), ("cache".into(), closed)]);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(not_ready(&named("db", None), closed).contains(&format!("127.0.0.1:{closed}")));
    }

    #[cfg(feature = "server")]
    #[tokio::test]
    async fn a_connect_that_hangs_on_a_full_backlog_still_ends_at_the_deadline() {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket
            .bind((std::net::Ipv4Addr::LOCALHOST, 0).into())
            .unwrap();
        // Never accepted: once its queue is full, a further connect waits on the kernel.
        let listener = socket.listen(1).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut queued = vec![];
        for _ in 0..8 {
            let connect = tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port));
            if let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_millis(200), connect).await
            {
                queued.push(stream);
            }
        }
        let mut late = vec![];
        let started = std::time::Instant::now();
        wait_ready(
            &[named("db", Some(port))],
            Duration::from_millis(500),
            |process, _| late.push(process.name.clone()),
        )
        .await;
        assert_eq!(late, vec!["db".to_string()]);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        drop(listener);
    }
}
