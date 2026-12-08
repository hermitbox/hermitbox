// SPDX-License-Identifier: AGPL-3.0-only
//! Legacy node exec uses the trusted supervisor too; it cannot bypass the process tier's
//! filesystem, syscall or network policy. The mutation is submitted once.
use super::journal::error;
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use hermitbox_agent::auth::{Claims, Scope, SigningKey};

impl ProcessRuntime {
    async fn raw(
        &self,
        name: &str,
        method: hyper::Method,
        path: &str,
        body: serde_json::Value,
        timeout: Duration,
        nonce: Option<(&'static str, &str)>,
    ) -> Result<Bytes, RuntimeError> {
        let entry = self.entry(name)?;
        let boot = entry
            .spec
            .agent
            .as_ref()
            .ok_or_else(|| error("Missing process agent"))?;
        let key = entry
            .spec
            .env
            .iter()
            .find(|(key, _)| key == &boot.secret_env)
            .and_then(|(_, key)| SigningKey::from_encoded(key).ok())
            .ok_or_else(|| error("Missing process signing material"))?;
        let port = entry
            .spec
            .ports
            .iter()
            .find(|p| p.container_port == boot.agent_port)
            .ok_or_else(|| error("Missing process endpoint"))?
            .host_port;
        let now = crate::clock::now().unix_timestamp();
        let token = key
            .sign(&Claims {
                sandbox: boot.sandbox.clone(),
                epoch: boot.epoch,
                issued_at: now,
                expires_at: now + hermitbox_agent::auth::TOKEN_LIFETIME_SECONDS,
                scope: Scope::Sandbox,
                max_ports: boot.spare_ports.len() as u16,
                max_exec_seconds: None,
                file: None,
            })
            .map_err(error)?;
        let mut headers = vec![
            ("authorization", format!("Bearer {token}")),
            ("content-type", "application/json".into()),
            (
                hermitbox_agent::contract::IDEMPOTENCY_HEADER,
                uuid::Uuid::new_v4().to_string(),
            ),
        ];
        if let Some((header, nonce)) = nonce {
            headers.push((header, nonce.into()));
        }
        let response = crate::http_client::send(
            method,
            &format!("http://127.0.0.1:{port}{path}"),
            &headers,
            crate::http_client::full(serde_json::to_vec(&body).map_err(error)?),
            None,
            timeout,
        )
        .await
        .map_err(error)?;
        let status = response.status();
        let bytes = tokio::time::timeout(
            timeout,
            crate::http_client::read_body(
                response,
                if nonce.is_some() {
                    hermitbox_agent::process_observation::MAX_RESPONSE_BYTES
                } else {
                    hermitbox_agent::contract::MAX_REQUEST_BYTES * 2
                },
            ),
        )
        .await
        .map_err(error)?
        .map_err(error)?;
        if !status.is_success() {
            // The agent's own code and message say why, bounded: it answers in its own words.
            const MAX_REASON: usize = 240;
            let reason = serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|body| {
                    let refusal = &body["error"];
                    Some(format!(
                        "{}: {}",
                        refusal["code"].as_str()?,
                        refusal["message"].as_str().unwrap_or_default()
                    ))
                })
                .map(|reason| format!(" ({})", reason.chars().take(MAX_REASON).collect::<String>()))
                .unwrap_or_default();
            return Err(error(format!("Process agent refused {status}{reason}")));
        }
        Ok(bytes)
    }
    async fn request(
        &self,
        name: &str,
        method: hyper::Method,
        path: &str,
        body: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, RuntimeError> {
        let bytes = self.raw(name, method, path, body, timeout, None).await?;
        if bytes.is_empty() {
            Ok(serde_json::Value::Null)
        } else {
            serde_json::from_slice(&bytes).map_err(error)
        }
    }
    pub(super) async fn agent_scope_proven(&self, entry: &Entry) -> bool {
        let Some(pid) = observe::matching_pid(entry.pid, entry.ticks) else {
            return false;
        };
        let Some(boot) = &entry.spec.agent else {
            return false;
        };
        let Some(key) = entry
            .spec
            .env
            .iter()
            .find(|(name, _)| name == &boot.secret_env)
            .and_then(|(_, value)| SigningKey::from_encoded(value).ok())
        else {
            return false;
        };
        let nonce = uuid::Uuid::new_v4().to_string();
        let Ok(response) = self
            .raw(
                &entry.spec.name,
                hyper::Method::GET,
                "/_hermitbox/health",
                serde_json::Value::Null,
                super::super::ENGINE_PROBE_TIMEOUT,
                Some((hermitbox_agent::process_observation::NONCE_HEADER, &nonce)),
            )
            .await
        else {
            return false;
        };
        let Ok(response) = serde_json::from_slice::<serde_json::Value>(&response) else {
            return false;
        };
        let Some(proof) = response
            .get("processObservation")
            .cloned()
            .and_then(|value| {
                serde_json::from_value::<hermitbox_agent::process_observation::Proof>(value).ok()
            })
        else {
            return false;
        };
        observe::matching_pid(entry.pid, entry.ticks) == Some(pid)
            && hermitbox_agent::process_observation::verify(
                &proof,
                &key.public_key(),
                &nonce,
                &boot.sandbox,
                boot.epoch,
                super::legacy::signed_agent_pid(entry, pid),
            )
    }
    pub(super) async fn agent_health(&self, name: &str) -> Result<(), RuntimeError> {
        self.request(
            name,
            hyper::Method::GET,
            "/_hermitbox/health",
            serde_json::Value::Null,
            Duration::from_millis(100),
        )
        .await
        .map(|_| ())
    }
    pub(super) async fn agent_retirement_challenge(&self, name: &str) -> Option<String> {
        let nonce = uuid::Uuid::new_v4().to_string();
        self.raw(
            name,
            hyper::Method::GET,
            "/_hermitbox/health",
            serde_json::Value::Null,
            super::super::ENGINE_PROBE_TIMEOUT,
            Some((hermitbox_agent::process_retirement::NONCE_HEADER, &nonce)),
        )
        .await
        .ok()
        .map(|_| nonce)
    }
    pub(super) async fn agent_exec(
        &self,
        name: &str,
        command: &[String],
        timeout: Duration,
        limit: usize,
    ) -> Result<ExecOutput, RuntimeError> {
        let started = self
            .request(
                name,
                hyper::Method::POST,
                "/_hermitbox/processes",
                serde_json::json!({"command":command,"timeout":timeout.as_secs().max(1)}),
                timeout,
            )
            .await?;
        let id = started
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| error("Process response omitted ID"))?;
        let waited = self
            .request(
                name,
                hyper::Method::GET,
                &format!("/_hermitbox/processes/{id}/wait"),
                serde_json::Value::Null,
                timeout + Duration::from_secs(1),
            )
            .await?;
        // The public compatibility transport consumes live NDJSON. This fallback retrieves the
        // bounded replay by the same API and never resubmits an uncertain command.
        let mut result = ExecOutput {
            exit_code: waited.get("code").and_then(serde_json::Value::as_i64),
            timed_out: waited
                .get("timedOut")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            ..Default::default()
        };
        let replay = self
            .raw(
                name,
                hyper::Method::GET,
                &format!("/_hermitbox/processes/{id}/output"),
                serde_json::Value::Null,
                timeout,
                None,
            )
            .await?;
        for line in replay
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
        {
            let event: serde_json::Value = serde_json::from_slice(line).map_err(error)?;
            if event["type"] == "output" {
                let decoded = STANDARD
                    .decode(event["bytes"].as_str().unwrap_or_default())
                    .map_err(error)?;
                let (buffer, truncated) = if event["stream"] == "stderr" {
                    (&mut result.stderr, &mut result.stderr_truncated)
                } else {
                    (&mut result.stdout, &mut result.stdout_truncated)
                };
                let room = limit.saturating_sub(buffer.len());
                *truncated |= decoded.len() > room;
                buffer.extend_from_slice(&decoded[..decoded.len().min(room)]);
            }
        }
        result.killed = waited
            .get("killed")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ProcessConfig;
    use hermitbox_agent::paths::DataDir;
    use hermitbox_agent::ports::Ports;
    use hermitbox_agent::process::Processes;
    use hermitbox_agent::server::{Agent, files_router, now};

    #[tokio::test]
    async fn scope_response_limit_accepts_ml_dsa_process_observation() {
        let dir = tempfile::tempdir().unwrap();
        let (key, _) = SigningKey::generate().unwrap();
        let public_key = key.public_key();
        let token = key
            .sign(&Claims {
                sandbox: "sandbox-scope".into(),
                epoch: 3,
                issued_at: now(),
                expires_at: now() + hermitbox_agent::auth::TOKEN_LIFETIME_SECONDS,
                scope: Scope::Sandbox,
                max_ports: 1,
                max_exec_seconds: None,
                file: None,
            })
            .unwrap();
        let agent = Arc::new(Agent {
            vm_resources: false,
            file_tasks: Default::default(),
            shells: Default::default(),
            logs: Arc::new(hermitbox_agent::logbook::Logbook::open(dir.path()).unwrap()),
            telemetry: Arc::default(),
            sandbox: "sandbox-scope".into(),
            epoch: 3,
            public_key,
            forked: Default::default(),
            retirement_nonce: Default::default(),
            key,
            data: DataDir::open(dir.path()).unwrap(),
            processes: Processes::new(dir.path().into(), "HERMITBOX_AGENT_SECRET_test".into()),
            ports: Ports::bind("sandbox-scope".into(), "example.test".into(), 0)
                .await
                .unwrap(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, files_router(agent)).await;
        });

        let nonce = uuid::Uuid::new_v4().to_string();
        let headers = vec![
            ("authorization", format!("Bearer {token}")),
            (
                hermitbox_agent::process_observation::NONCE_HEADER,
                nonce.clone(),
            ),
        ];
        let response = crate::http_client::send(
            hyper::Method::GET,
            &format!("http://{addr}/_hermitbox/health"),
            &headers,
            crate::http_client::empty(),
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), hyper::StatusCode::OK);
        let read = crate::http_client::read_body(
            response,
            hermitbox_agent::process_observation::MAX_RESPONSE_BYTES,
        )
        .await
        .unwrap();
        server.abort();

        assert!(
            read.len() > 4096
                && read.len() <= hermitbox_agent::process_observation::MAX_RESPONSE_BYTES
        );
        let parsed: serde_json::Value = serde_json::from_slice(&read).unwrap();
        let decoded: hermitbox_agent::process_observation::Proof =
            serde_json::from_value(parsed["processObservation"].clone()).unwrap();
        assert_eq!(decoded.observation.nonce, nonce);
        assert_eq!(decoded.observation.sandbox, "sandbox-scope");
        assert_eq!(decoded.observation.epoch, 3);
        assert_eq!(decoded.observation.pid, std::process::id());
    }

    /// A namespaced supervisor's agent is PID 1 of its own namespace and signs that; the host proves
    /// it as such, so a second sandbox's native tools stay on while the first one runs.
    #[tokio::test]
    async fn a_namespaced_agent_signing_pid_one_is_proven_scoped_and_a_plain_one_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = ProcessRuntime::new(dir.path(), ProcessConfig::default()).unwrap();
        let (key, encoded) = SigningKey::generate().unwrap();
        let signer = Arc::new(key);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = axum::Router::new().route(
            "/_hermitbox/health",
            axum::routing::get(move |headers: axum::http::HeaderMap| {
                let signer = signer.clone();
                async move {
                    let nonce = headers
                        .get(hermitbox_agent::process_observation::NONCE_HEADER)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or_default()
                        .to_string();
                    let proof = hermitbox_agent::process_observation::sign(
                        &signer,
                        hermitbox_agent::process_observation::Observation {
                            nonce,
                            sandbox: "scoped".into(),
                            epoch: 4,
                            pid: 1,
                            ipc_scoped: true,
                        },
                    );
                    axum::Json(serde_json::json!({ "processObservation": proof }))
                }
            }),
        );
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let mut supervisor = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let spec: crate::runtime::ContainerSpec = serde_json::from_value(serde_json::json!({
            "name": "scoped", "image": "", "env": [["HERMITBOX_AGENT_SECRET", encoded]],
            "labels": {},
            "agent": {"binary": "", "sandbox": "scoped", "epoch": 4,
                "secret_env": "HERMITBOX_AGENT_SECRET", "domain": "hermitbox.test",
                "agent_port": hermitbox_agent::contract::AGENT_PORT, "spare_ports": [],
                "keep_alive": true},
            "user": "", "memory_bytes": 0, "cpu_shares": 0, "pids_limit": 0,
            "read_only_rootfs": true, "tmp_size_mb": 0, "data_dir": dir.path(),
            "mount_path": "/data",
            "ports": [{"container_port": hermitbox_agent::contract::AGENT_PORT, "protocol": "tcp",
                "host_ips": ["127.0.0.1"], "host_port": port}],
            "stop_signal": "SIGTERM", "stop_timeout_secs": 0, "network": "",
            "internal_network": false, "log_max_size_mb": 0, "log_max_files": 0,
            "oom_score_adj": 0
        }))
        .unwrap();
        runtime.create_entry(&spec).unwrap();
        let mut entry = runtime.entry("scoped").unwrap();
        entry.pid = Some(supervisor.id());
        entry.ticks = super::super::observe::identity(supervisor.id());
        entry.namespaced = Some(super::super::namespaces::Namespaced {
            private_network: false,
        });
        runtime.save(entry.clone()).unwrap();
        let namespaced = runtime.agent_scope_proven(&entry).await;
        entry.namespaced = None;
        runtime.save(entry.clone()).unwrap();
        let plain = runtime.agent_scope_proven(&entry).await;
        supervisor.kill().unwrap();
        supervisor.wait().unwrap();
        server.abort();
        assert!(namespaced, "a namespaced agent's PID 1 proof is its own");
        assert!(!plain, "a plain launch's proof must name the host's PID");
    }
}
