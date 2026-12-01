// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! The real bootstrap executable preserves listener addresses and retires an intentional stop.
//! Kernel process-tier restrictions have separate fail-closed tests; these use local owned agents.

use hermitbox_agent::auth::{Claims, Scope, SigningKey, TOKEN_LIFETIME_SECONDS};
use std::{
    collections::HashSet,
    net::{Ipv4Addr, TcpListener, UdpSocket},
    process::{Child, Command, Stdio},
    sync::{Mutex, OnceLock},
    time::Duration,
};

struct Supervisor(Child);
impl Drop for Supervisor {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn failed_request(child: &mut Child, problem: impl std::fmt::Display, secret: &str) -> ! {
    use std::io::Read;
    let status = child.try_wait();
    let _ = child.kill();
    let _ = child.wait();
    let mut bytes = Vec::new();
    if let Some(stderr) = child.stderr.take() {
        let _ = stderr.take(8192).read_to_end(&mut bytes);
    }
    let diagnostics = String::from_utf8_lossy(&bytes).replace(secret, "[redacted]");
    panic!(
        "Bootstrap request failed: {problem}; child before cleanup: {status:?}; stderr: {diagnostics}"
    );
}

/// Linux's default `net.ipv4.ip_local_port_range` (Documentation/networking/ip-sysctl.rst) when
/// procfs is unreadable.
const DEFAULT_EPHEMERAL_PORT_RANGE: (u16, u16) = (32768, 60999);
/// Start of the unprivileged scan below Linux's ephemeral range so spawned tests never collide
/// with outbound client source ports (which can self-connect on TCP simultaneous open).
const TEST_PORT_FLOOR: u16 = 10000;
const TEST_PORT_CEILING: u16 = 65000;

fn ephemeral_port_range() -> (u16, u16) {
    let Ok(text) = std::fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range") else {
        return DEFAULT_EPHEMERAL_PORT_RANGE;
    };
    let mut parts = text.split_whitespace();
    match (
        parts.next().and_then(|value| value.parse::<u16>().ok()),
        parts.next().and_then(|value| value.parse::<u16>().ok()),
    ) {
        (Some(low), Some(high)) if low <= high => (low, high),
        _ => DEFAULT_EPHEMERAL_PORT_RANGE,
    }
}

/// Reserve a distinct unprivileged port outside Linux's ephemeral range across all IPv4
/// interfaces, avoiding parallel-test collisions (including across 127.0.0.1 and 127.0.0.2) and
/// TCP self-connect while the bootstrap child binds its listeners.
fn reserve_port() -> u16 {
    static RESERVED: OnceLock<Mutex<HashSet<u16>>> = OnceLock::new();
    let (low, high) = ephemeral_port_range();
    let mut reserved = RESERVED
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap();
    let base = TEST_PORT_FLOOR.saturating_add(u16::try_from(std::process::id() % 10000).unwrap());
    let below = (base..low).chain(TEST_PORT_FLOOR..base.min(low));
    let above = high.saturating_add(1)..=TEST_PORT_CEILING;
    for port in below.chain(above) {
        if reserved.contains(&port) {
            continue;
        }
        if let Ok(listener) = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)) {
            drop(listener);
            reserved.insert(port);
            return port;
        }
    }
    panic!("no free non-ephemeral test port available");
}

fn health_client() -> reqwest::Client {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(1))
        .build()
        .unwrap()
}

async fn bootstrap_health(
    client: &reqwest::Client,
    port: u16,
    token: &str,
    pid: u32,
) -> Result<(), Box<dyn std::error::Error>> {
    let response = client
        .get(format!("http://127.0.0.1:{port}/_hermitbox/health"))
        .bearer_auth(token)
        .header(
            hermitbox_agent::process_observation::NONCE_HEADER,
            "bootstrap-readiness",
        )
        .send()
        .await?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("health returned {}", response.status()).into());
    }
    let health: serde_json::Value = serde_json::from_slice(&response.bytes().await?)?;
    if health["status"] != "ok" || health["processObservation"]["observation"]["pid"] != pid {
        return Err("health did not identify the bootstrap child".into());
    }
    Ok(())
}

async fn wait_for_bootstrap(
    child: &mut Child,
    client: &reqwest::Client,
    port: u16,
    key: &SigningKey,
    secret: &str,
) {
    let now = hermitbox_agent::telemetry::now();
    let token = key
        .sign(&Claims {
            sandbox: "one".into(),
            epoch: 1,
            issued_at: now,
            expires_at: now + TOKEN_LIFETIME_SECONDS,
            scope: Scope::Routes,
            max_ports: 0,
            max_exec_seconds: None,
            file: None,
        })
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while let Err(problem) = bootstrap_health(client, port, &token, child.id()).await {
        if child.try_wait().unwrap().is_some() || tokio::time::Instant::now() >= deadline {
            failed_request(child, problem, secret);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[test]
fn reserved_test_ports_stay_distinct_and_outside_ephemeral_range() {
    let (low, high) = ephemeral_port_range();
    let first = reserve_port();
    let second = reserve_port();
    assert_ne!(first, second);
    for port in [first, second] {
        assert!(
            port < low || port > high,
            "reserved port {port} fell inside ephemeral range {low}..={high}"
        );
    }
}

#[tokio::test]
async fn bootstrap_readiness_requires_a_successful_health_response() {
    use axum::http::StatusCode;

    let pid = std::process::id();
    let unavailable = StatusCode::SERVICE_UNAVAILABLE;
    let client = health_client();
    for (status, reported_pid, expected) in [
        (unavailable, pid, format!("health returned {unavailable}")),
        (
            StatusCode::OK,
            pid + 1,
            "health did not identify the bootstrap child".into(),
        ),
    ] {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/_hermitbox/health",
            axum::routing::get(move || async move {
                let health =
                    serde_json::json!({"status":"ok", "processObservation":{"observation":{"pid":reported_pid}}});
                (status, axum::Json(health))
            }),
        );
        let server = tokio::spawn(axum::serve(listener, app).into_future());
        let result = bootstrap_health(&client, port, "test", pid).await;
        server.abort();
        assert_eq!(result.unwrap_err().to_string(), expected);
    }
}

#[tokio::test]
async fn agent_and_spare_listeners_are_unreachable_on_non_configured_interfaces() {
    // RFC 5737 TEST-NET-1 chooses an outbound route without sending a UDP datagram.
    let route = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
    route.connect("192.0.2.1:9").unwrap();
    let outside = route.local_addr().unwrap().ip();
    assert!(!outside.is_loopback() && !outside.is_unspecified());
    let agent_port = reserve_port();
    let spare_port = reserve_port();
    let addresses =
        serde_json::json!({agent_port.to_string(): ["127.0.0.1"], spare_port.to_string(): ["127.0.0.2"]}).to_string();
    let data = tempfile::tempdir().unwrap();
    let (key, encoded) = SigningKey::generate().unwrap();
    let client = health_client();
    let mut child = Supervisor(
        Command::new(env!("CARGO_BIN_EXE_hermitbox-agent"))
            .args([
                "--sandbox",
                "one",
                "--epoch",
                "1",
                "--data",
                data.path().to_str().unwrap(),
                "--domain",
                "hermitbox.test",
                "--port",
                &agent_port.to_string(),
                "--spare-ports",
                &spare_port.to_string(),
                "--secret-env",
                "TEST_BOOTSTRAP_SECRET",
                "--host-bindings",
                &addresses,
                "--keep-alive",
            ])
            .env("TEST_BOOTSTRAP_SECRET", &encoded)
            .env_remove(hermitbox_agent::process_policy::POLICY_ENV)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    wait_for_bootstrap(&mut child.0, &client, agent_port, &key, &encoded).await;
    assert!(
        tokio::net::TcpStream::connect((outside, agent_port))
            .await
            .is_err()
    );
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.2", agent_port))
            .await
            .is_err()
    );
    tokio::net::TcpStream::connect(("127.0.0.2", spare_port))
        .await
        .unwrap_or_else(|problem| failed_request(&mut child.0, problem, &encoded));
    assert!(
        tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, spare_port))
            .await
            .is_err()
    );
    assert!(
        tokio::net::TcpStream::connect((outside, spare_port))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn process_spare_cannot_forward_a_service_outside_its_supervisor_tree() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let agent_port = reserve_port();
    let spare_port = reserve_port();
    let bindings =
        serde_json::json!({agent_port.to_string(): ["127.0.0.1"], spare_port.to_string(): ["127.0.0.1"]}).to_string();
    let data = tempfile::tempdir().unwrap();
    let (key, encoded) = SigningKey::generate().unwrap();
    let health = health_client();
    let mut child = Supervisor(
        Command::new(env!("CARGO_BIN_EXE_hermitbox-agent"))
            .args([
                "--sandbox",
                "one",
                "--epoch",
                "1",
                "--data",
                data.path().to_str().unwrap(),
                "--domain",
                "hermitbox.test",
                "--port",
                &agent_port.to_string(),
                "--spare-ports",
                &spare_port.to_string(),
                "--secret-env",
                "TEST_BOOTSTRAP_SECRET",
                "--host-bindings",
                &bindings,
                "--keep-alive",
            ])
            .env("TEST_BOOTSTRAP_SECRET", &encoded)
            .env_remove(hermitbox_agent::process_policy::POLICY_ENV)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    wait_for_bootstrap(&mut child.0, &health, agent_port, &key, &encoded).await;
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let victim = listener.local_addr().unwrap().port();
    let app = axum::Router::new().route(
        "/",
        axum::routing::get(move || {
            let count = count.clone();
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                "victim data"
            }
        }),
    );
    let server = tokio::spawn(axum::serve(listener, app).into_future());
    let now = hermitbox_agent::telemetry::now();
    let token = key
        .sign(&Claims {
            sandbox: "one".into(),
            epoch: 1,
            issued_at: now,
            expires_at: now + TOKEN_LIFETIME_SECONDS,
            scope: Scope::Sandbox,
            max_ports: 1,
            max_exec_seconds: Some(10),
            file: None,
        })
        .unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let assigned = client
        .post(format!("http://127.0.0.1:{agent_port}/_hermitbox/ports"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(serde_json::json!({"port":victim}).to_string())
        .send()
        .await
        .unwrap_or_else(|problem| failed_request(&mut child.0, problem, &encoded));
    assert!(assigned.status().is_success());
    let response = client
        .get(format!("http://127.0.0.1:{spare_port}/"))
        .header(
            hermitbox_agent::contract::FORWARD_HEADER,
            victim.to_string(),
        )
        .send()
        .await;
    server.abort();
    assert!(
        response.is_err(),
        "the process proxy reached a co-resident service"
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "the victim received an application request"
    );
}

struct OwnedPty(std::os::fd::OwnedFd);

impl Drop for OwnedPty {
    fn drop(&mut self) {
        let _ = rustix::process::pidfd_send_signal(&self.0, rustix::process::Signal::KILL);
    }
}

#[tokio::test]
async fn intentional_stop_retires_a_detached_term_resistant_pty() {
    use hermitbox_agent::process::{Command as ProcessCommand, Start};

    let port = reserve_port();
    let bindings = serde_json::json!({port.to_string(): ["127.0.0.1"]}).to_string();
    let data = tempfile::tempdir().unwrap();
    let (key, encoded) = SigningKey::generate().unwrap();
    let health = health_client();
    let mut child = Supervisor(
        Command::new(env!("CARGO_BIN_EXE_hermitbox-agent"))
            .args([
                "--sandbox",
                "one",
                "--epoch",
                "1",
                "--data",
                data.path().to_str().unwrap(),
                "--domain",
                "hermitbox.test",
                "--port",
                &port.to_string(),
                "--secret-env",
                "TEST_BOOTSTRAP_SECRET",
                "--host-bindings",
                &bindings,
                "--keep-alive",
            ])
            .env("TEST_BOOTSTRAP_SECRET", &encoded)
            .env_remove(hermitbox_agent::process_policy::POLICY_ENV)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    wait_for_bootstrap(&mut child.0, &health, port, &key, &encoded).await;
    let now = hermitbox_agent::telemetry::now();
    let token = key
        .sign(&Claims {
            sandbox: "one".into(),
            epoch: 1,
            issued_at: now,
            expires_at: now + TOKEN_LIFETIME_SECONDS,
            scope: Scope::Sandbox,
            max_ports: 0,
            max_exec_seconds: None,
            file: None,
        })
        .unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let request = Start {
        command: ProcessCommand::Shell(
            "trap '' TERM; printf 'term-resistant-ready\\n'; \
             while read line; do printf 'received:%s\\n' \"$line\"; done"
                .into(),
        ),
        env: Default::default(),
        cwd: None,
        stdin: true,
        pty: true,
        cols: Some(80),
        rows: Some(24),
        timeout: None,
    };
    let response = client
        .post(format!("http://127.0.0.1:{port}/_hermitbox/processes"))
        .bearer_auth(&token)
        .header(
            hermitbox_agent::contract::IDEMPOTENCY_HEADER,
            "shutdown-pty",
        )
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(serde_json::to_vec(&request).unwrap())
        .send()
        .await
        .unwrap_or_else(|problem| failed_request(&mut child.0, problem, &encoded));
    assert!(response.status().is_success());
    let process: serde_json::Value =
        serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
    let id = process["id"].as_str().unwrap();
    let pid = i32::try_from(process["pid"].as_u64().unwrap()).unwrap();
    let owned_pty = OwnedPty(
        rustix::process::pidfd_open(
            rustix::process::Pid::from_raw(pid).unwrap(),
            rustix::process::PidfdFlags::empty(),
        )
        .unwrap(),
    );
    let socket = format!("ws://127.0.0.1:{port}/_hermitbox/processes/{id}/ws");
    detached_terminal_output(&socket, &token, "term-resistant-ready").await;
    let written = client
        .post(format!(
            "http://127.0.0.1:{port}/_hermitbox/processes/{id}/stdin"
        ))
        .bearer_auth(&token)
        .body("live\n")
        .send()
        .await
        .unwrap();
    assert!(written.status().is_success());
    detached_terminal_output(&socket, &token, "received:live").await;
    let observed = client
        .get(format!("http://127.0.0.1:{port}/_hermitbox/processes/{id}"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    let observed: serde_json::Value =
        serde_json::from_slice(&observed.bytes().await.unwrap()).unwrap();
    assert_eq!(
        observed["running"], true,
        "detaching does not retire a live terminal"
    );
    println!("real bootstrap holds a detached TERM-resistant PTY");
    rustix::process::kill_process(
        rustix::process::Pid::from_child(&child.0),
        rustix::process::Signal::TERM,
    )
    .unwrap();
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            break status;
        }
        assert!(
            tokio::time::Instant::now() < until,
            "intentional stop retained live PTY blocking I/O"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(
        status.code(),
        Some(0),
        "bootstrap handles TERM without being killed by its owner"
    );
    assert!(
        std::fs::symlink_metadata(format!("/proc/{pid}"))
            .is_err_and(|problem| problem.kind() == std::io::ErrorKind::NotFound),
        "the owned TERM-resistant PTY is retired before bootstrap exit"
    );
    drop(owned_pty);
}

async fn detached_terminal_output(url: &str, token: &str, expected: &str) {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    tokio::time::timeout(Duration::from_secs(3), async {
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        request.headers_mut().insert(
            "sec-websocket-protocol",
            hermitbox_agent::contract::WEBSOCKET_PROTOCOL
                .parse()
                .unwrap(),
        );
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let mut output = String::new();
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            if !frame.is_text() {
                continue;
            }
            let event: serde_json::Value =
                serde_json::from_str(&frame.into_text().unwrap()).unwrap();
            if event["type"] == "output" {
                let bytes = STANDARD.decode(event["bytes"].as_str().unwrap()).unwrap();
                output.push_str(&String::from_utf8(bytes).unwrap());
                if output.contains(expected) {
                    socket.close(None).await.unwrap();
                    break;
                }
            }
        }
    })
    .await
    .expect("the owned live terminal reaches its expected output before detachment");
}
