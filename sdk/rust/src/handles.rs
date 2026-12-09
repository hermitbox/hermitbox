// SPDX-License-Identifier: Apache-2.0
//! Sandbox and snapshot handles composing the public and direct agent APIs. State changes follow
//! server responses, refresh is explicit, and lifecycle mutations invalidate cached agent tokens.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use http::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{RwLock, mpsc};
use uuid::Uuid;

use crate::agent::{Agent, Process, StartOptions, StdinInput, Terminal, TerminalOptions};
use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::files::{FileData, Files, SyncResult};
use crate::generated::agent::{KernelLanguage, KernelView, MountView};
use crate::generated::api::{
    Guarantee, Isolation, LifetimeRequest, NetworkMode, Sandbox as SandboxView, SandboxBackend,
    SandboxEndpoint, SandboxEvent, SandboxExplanations, SandboxMetricsHistory,
    SandboxMetricsSample, SandboxState, Snapshot as SnapshotView,
};
use crate::generated::defaults::{
    KERNELS_VERSION, RUN_TIMEOUT_SECONDS, SECOND_MS, TEMPLATE_STEP_TIMEOUT_SECONDS,
};
use crate::generated::operations::Command;
use crate::git::Git;
use crate::kernels::{Kernel, KernelOptions};
use crate::logs::{LogRecord, LogsOptions};
use crate::options::{EventsOptions, SandboxOptions, TopOptions, make_options};
use crate::run::{CommandStream, RunOptions, RunResult};
use crate::shell::{Shell, ShellOptions};
use crate::tools::{Browser, Desktop, Ssh, list_mounts};
use crate::transport::{
    BoxStream, ByteStream, ReceiverStream, Transport, encode_query, encode_segment,
    is_transient_gateway, ndjson_stream,
};

/// Handle to a saved snapshot of a sandbox's persistent data.
#[derive(Clone)]
pub struct Snapshot {
    api: Transport,
    view: SnapshotView,
    sandbox_id: String,
}

impl std::fmt::Debug for Snapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Snapshot")
            .field("id", &self.view.id)
            .field("sandbox_id", &self.sandbox_id)
            .finish()
    }
}

impl Serialize for Snapshot {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        self.view.serialize(serializer)
    }
}

impl Snapshot {
    pub(crate) fn new(api: Transport, view: SnapshotView, sandbox_id: String) -> Self {
        Self {
            api,
            view,
            sandbox_id,
        }
    }

    pub fn id(&self) -> &str {
        &self.view.id
    }

    pub fn view(&self) -> &SnapshotView {
        &self.view
    }

    /// Fork an independent sandbox from this snapshot with default options.
    pub async fn fork(&self) -> Result<Sandbox> {
        self.fork_with(SandboxOptions::default()).await
    }

    /// Fork an independent sandbox from this snapshot with custom options.
    pub async fn fork_with(&self, options: SandboxOptions) -> Result<Sandbox> {
        let mut body = make_options(&options)?;
        body.image = None;
        body.snapshot = None;
        body.template = None;
        let key = options
            .idempotency_key
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let path = format!("/v1/snapshots/{}/sandboxes", encode_segment(&self.view.id));
        let view: SandboxView = self
            .api
            .request_json(&path, Method::POST, &body, Some(&key))
            .await?;
        let sandbox = Sandbox::new(self.api.clone(), view);
        if options.make.start == Some(false)
            || sandbox.view().await.template_preview.is_none()
            || sandbox.state().await != SandboxState::Running
        {
            return Ok(sandbox);
        }
        if let Err(error) = sandbox.prepare_preview(None).await {
            return Err(error.with_sandbox_context(sandbox.id()));
        }
        Ok(sandbox)
    }

    /// Delete this snapshot and return whether it existed.
    pub async fn delete(&self) -> Result<bool> {
        #[derive(Deserialize)]
        struct Deleted {
            existed: bool,
        }
        let path = format!(
            "/v1/sandboxes/{}/snapshots/{}",
            encode_segment(&self.sandbox_id),
            encode_segment(&self.view.id)
        );
        let response: Deleted = self.api.request(&path, Method::DELETE, None, None).await?;
        Ok(response.existed)
    }
}

/// Handle to a Hermitbox sandbox. Cheaply cloneable; shares its cached view and agent capability.
#[derive(Clone)]
pub struct Sandbox {
    api: Transport,
    id: String,
    agent: Agent,
    view: Arc<RwLock<SandboxView>>,
    preview_url: Arc<RwLock<Option<String>>>,
    files: Files,
    git: Git,
    desktop: Desktop,
    browser: Browser,
    ssh: Ssh,
}

impl std::fmt::Debug for Sandbox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Sandbox").field("id", &self.id).finish()
    }
}

impl Sandbox {
    pub(crate) fn new(api: Transport, view: SandboxView) -> Self {
        let id = view.id.clone();
        let shared_view = Arc::new(RwLock::new(view));
        let agent = Agent::new(api.clone(), id.clone());
        let files = Files::new(
            api.clone(),
            id.clone(),
            agent.clone(),
            Arc::clone(&shared_view),
        );
        let git = Git::new(agent.clone(), Arc::clone(&shared_view));
        let desktop = Desktop::new(agent.clone());
        let browser = Browser::new(agent.clone());
        let ssh = Ssh::new(agent.clone(), api.clone(), id.clone());
        Self {
            api,
            id,
            agent,
            view: shared_view,
            preview_url: Arc::new(RwLock::new(None)),
            files,
            git,
            desktop,
            browser,
            ssh,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub async fn view(&self) -> SandboxView {
        self.view.read().await.clone()
    }

    pub async fn state(&self) -> SandboxState {
        self.view.read().await.state
    }

    pub async fn isolation(&self) -> Isolation {
        self.view.read().await.isolation
    }

    /// The network policy it holds, as last read.
    pub async fn network_mode(&self) -> NetworkMode {
        self.view.read().await.network
    }

    pub async fn guarantees(&self) -> Option<BTreeMap<Guarantee, bool>> {
        self.view.read().await.guarantees.clone()
    }

    pub async fn backend(&self) -> Option<SandboxBackend> {
        self.view.read().await.backend.clone()
    }

    pub async fn units(&self) -> Option<u64> {
        self.view.read().await.units
    }

    pub async fn preview_url(&self) -> Option<String> {
        self.preview_url.read().await.clone()
    }

    pub fn files(&self) -> &Files {
        &self.files
    }

    pub fn git(&self) -> &Git {
        &self.git
    }

    pub fn desktop(&self) -> &Desktop {
        &self.desktop
    }

    pub fn browser(&self) -> &Browser {
        &self.browser
    }

    pub fn ssh(&self) -> &Ssh {
        &self.ssh
    }

    fn path(&self, suffix: &str) -> String {
        format!("/v1/sandboxes/{}{suffix}", encode_segment(&self.id))
    }

    /// Wait for the template's readiness check inside the sandbox and expose its preview port.
    pub async fn prepare_preview(&self, timeout: Option<DurationSpec>) -> Result<()> {
        let view = self.view().await;
        let Some(preview) = view.template_preview else {
            return Ok(());
        };
        if view.state != SandboxState::Running {
            return Err(HermitboxError::local_with_details(
                "template_not_ready",
                "Template sandbox is not running",
                json!({ "sandboxId": self.id }),
            ));
        }
        let started = Instant::now();
        let asked_secs = match timeout {
            Some(duration) => duration
                .to_seconds()?
                .min(TEMPLATE_STEP_TIMEOUT_SECONDS as f64),
            None => TEMPLATE_STEP_TIMEOUT_SECONDS as f64,
        };
        let initial_deadline = started + Duration::from_secs_f64(asked_secs);
        self.wait_agent_answering(initial_deadline).await?;
        let limit = with_preview_deadline(initial_deadline, self.exec_limit_seconds()).await?;
        let effective_secs = match limit {
            Some(cap) => asked_secs.min(cap as f64),
            None => asked_secs,
        };
        let deadline = started + Duration::from_secs_f64(effective_secs);
        let check_key = Uuid::new_v4().to_string();
        let check_timeout = effective_secs.ceil().max(1.0) as u64;
        loop {
            self.wait_agent_answering(deadline).await?;
            let outcome = with_preview_deadline(
                deadline,
                self.run_with(
                    preview.check.clone(),
                    RunOptions::new()
                        .timeout(check_timeout)
                        .idempotency_key(check_key.clone()),
                ),
            )
            .await;
            match outcome {
                Ok(result) => {
                    if result.code != Some(0) {
                        return Err(HermitboxError::local_with_details(
                            "template_not_ready",
                            "The template readiness check failed",
                            json!({
                                "sandboxId": self.id,
                                "code": result.code,
                                "timedOut": result.timed_out,
                            }),
                        ));
                    }
                    break;
                }
                Err(error) if is_restarting(&error) && Instant::now() <= deadline => {
                    self.agent.invalidate().await;
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        let url = with_preview_deadline(deadline, self.expose(preview.port)).await?;
        *self.preview_url.write().await = Some(url);
        Ok(())
    }

    async fn wait_agent_answering(&self, deadline: Instant) -> Result<()> {
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(preview_timeout_error());
            }
            match with_preview_deadline(
                deadline,
                self.agent.raw(
                    "/_hermitbox/health",
                    Method::GET,
                    None,
                    Vec::new(),
                    Some(remaining),
                ),
            )
            .await
            {
                Ok(_) => return Ok(()),
                Err(error) if is_restarting(&error) => {
                    let sleep_for = deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(SECOND_MS / 10));
                    if sleep_for.is_zero() {
                        return Err(preview_timeout_error());
                    }
                    tokio::time::sleep(sleep_for).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Scoped sandbox-local MCP URL carrying the short-lived agent token.
    pub async fn mcp_url(&self) -> Result<String> {
        let credential = self.agent.token().await?;
        let mut parsed = url::Url::parse(&format!(
            "{}/_hermitbox/mcp",
            credential.url.trim_end_matches('/')
        ))
        .map_err(|error| HermitboxError::local("invalid_url", error.to_string()))?;
        parsed
            .query_pairs_mut()
            .append_pair("token", &credential.token);
        Ok(parsed.to_string())
    }

    /// Refresh the sandbox view from control and invalidate its cached agent capability.
    pub async fn refresh(&self) -> Result<SandboxView> {
        self.agent.invalidate().await;
        let next: SandboxView = self
            .api
            .request(&self.path(""), Method::GET, None, None)
            .await?;
        *self.view.write().await = next.clone();
        Ok(next)
    }

    /// Maximum command timeout permitted by this sandbox's project, when capped.
    pub async fn exec_limit_seconds(&self) -> Result<Option<u64>> {
        Ok(self.agent.token().await?.max_exec_seconds)
    }

    fn start_command(
        &self,
        command: Command,
        options: RunOptions,
    ) -> impl std::future::Future<Output = Result<Process>> + Send + 'static {
        let agent = self.agent.clone();
        let view = Arc::clone(&self.view);
        async move {
            let workdir = view.read().await.workdir.clone();
            let mut start = StartOptions {
                cwd: options.cwd.or(workdir),
                env: options.env,
                pty: false,
                cols: None,
                rows: None,
                stdin: options.stdin.map(StdinInput::Bytes),
                timeout: Some(
                    options
                        .timeout
                        .unwrap_or(DurationSpec::Seconds(RUN_TIMEOUT_SECONDS as f64)),
                ),
                idempotency_key: options.idempotency_key,
            };
            if start.cwd.is_none() {
                start.cwd = None;
            }
            agent.start(command, start).await
        }
    }

    /// Run a command to completion and return its bounded `RunResult`.
    pub async fn run(&self, command: impl Into<Command>) -> Result<RunResult> {
        self.run_with(command, RunOptions::default()).await
    }

    /// Run a command with options and return its bounded `RunResult`.
    pub async fn run_with(
        &self,
        command: impl Into<Command>,
        options: RunOptions,
    ) -> Result<RunResult> {
        let mut stream = CommandStream::start(self.start_command(command.into(), options), false);
        stream.result().await
    }

    /// Start a command eagerly and return a `CommandStream` for live output and final result.
    pub fn stream(&self, command: impl Into<Command>) -> CommandStream {
        self.stream_with(command, RunOptions::default())
    }

    /// Start a command eagerly with options and return a `CommandStream`.
    pub fn stream_with(&self, command: impl Into<Command>, options: RunOptions) -> CommandStream {
        CommandStream::start(self.start_command(command.into(), options), true)
    }

    /// Spawn a background process inside the sandbox with default options.
    pub async fn spawn(&self, command: impl Into<Command>) -> Result<Process> {
        self.spawn_with(command, StartOptions::default()).await
    }

    /// Spawn a background process inside the sandbox with explicit `StartOptions`.
    pub async fn spawn_with(
        &self,
        command: impl Into<Command>,
        mut options: StartOptions,
    ) -> Result<Process> {
        if options.cwd.is_none() {
            options.cwd = self.view.read().await.workdir.clone();
        }
        self.agent.start(command.into(), options).await
    }

    /// List retained process handles inside the sandbox.
    pub async fn processes(&self) -> Result<Vec<Process>> {
        self.agent.processes().await
    }

    /// Signal all running processes in the sandbox once and return their IDs.
    pub async fn kill_all(&self) -> Result<Vec<String>> {
        #[derive(Deserialize)]
        struct Killed {
            killed: Vec<String>,
        }
        let response: Killed = self
            .agent
            .request_v2("/_hermitbox/processes/kill-all", Method::POST, None)
            .await?;
        Ok(response.killed)
    }

    /// Open a persistent Python kernel context inside the sandbox.
    pub async fn python(&self, options: KernelOptions) -> Result<Kernel> {
        Kernel::open(self.agent.clone(), KernelLanguage::Python, options).await
    }

    /// Open a persistent JavaScript kernel context inside the sandbox.
    pub async fn javascript(&self, options: KernelOptions) -> Result<Kernel> {
        Kernel::open(self.agent.clone(), KernelLanguage::Javascript, options).await
    }

    /// List active language kernels inside the sandbox.
    pub async fn kernels(&self) -> Result<Vec<KernelView>> {
        #[derive(Deserialize)]
        struct Listed {
            kernels: Vec<KernelView>,
        }
        self.agent.require_kernels(KERNELS_VERSION).await?;
        let listed: Listed = self
            .agent
            .request("/_hermitbox/kernels", Method::GET, None, None)
            .await?;
        Ok(listed.kernels)
    }

    /// Open a persistent pipe-shell session inside the sandbox.
    pub async fn shell(&self, options: ShellOptions) -> Result<Shell> {
        #[derive(Deserialize)]
        struct ShellCreated {
            id: String,
        }
        let cwd = match options.cwd {
            Some(dir) => Some(dir),
            None => self.view.read().await.workdir.clone(),
        };
        let mut body = serde_json::Map::new();
        if let Some(dir) = cwd {
            body.insert("cwd".to_owned(), Value::String(dir));
        }
        if !options.env.is_empty() {
            body.insert(
                "env".to_owned(),
                serde_json::to_value(options.env)
                    .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?,
            );
        }
        let created: ShellCreated = self
            .agent
            .request_v2(
                "/_hermitbox/shells",
                Method::POST,
                Some(Value::Object(body)),
            )
            .await?;
        Ok(Shell::new(self.agent.clone(), created.id))
    }

    /// List configured bucket mounts inside the sandbox.
    pub async fn mounts(&self) -> Result<Vec<MountView>> {
        list_mounts(&self.agent).await
    }

    /// Write a file into persistent storage (shorthand for `sandbox.files().write`).
    pub async fn write(&self, path: &str, data: impl Into<FileData>) -> Result<()> {
        self.files.write(path, data).await
    }

    /// Read a UTF-8 file from persistent storage (shorthand for `sandbox.files().read`).
    pub async fn read(&self, path: &str) -> Result<String> {
        self.files.read(path).await
    }

    /// Read raw bytes from persistent storage (shorthand for `sandbox.files().read_bytes`).
    pub async fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.files.read_bytes(path).await
    }

    /// Stream raw bytes from persistent storage (shorthand for `sandbox.files().read_stream`).
    pub async fn read_stream(&self, path: &str) -> Result<ByteStream> {
        self.files.read_stream(path).await
    }

    /// Sync a local directory into `remote_dir` by SHA-256 without deleting remote files.
    pub async fn sync(&self, local_dir: impl AsRef<Path>, remote_dir: &str) -> Result<SyncResult> {
        self.files.sync(local_dir, remote_dir).await
    }

    /// Save a snapshot of persistent data. If this handle previously prepared a template preview
    /// while running, waits for the restarted sandbox's preview to pass readiness again.
    pub async fn snapshot(&self) -> Result<Snapshot> {
        let view: SnapshotView = self
            .api
            .request(&self.path("/snapshots"), Method::POST, None, None)
            .await?;
        let has_preview = self.preview_url.read().await.is_some();
        if self.state().await == SandboxState::Running && has_preview {
            self.agent.invalidate().await;
            self.prepare_preview(None).await?;
        }
        Ok(Snapshot::new(self.api.clone(), view, self.id.clone()))
    }

    /// List snapshots owned by this sandbox.
    pub async fn snapshots(&self) -> Result<Vec<Snapshot>> {
        #[derive(Deserialize)]
        struct Listed {
            snapshots: Vec<SnapshotView>,
        }
        let listed: Listed = self
            .api
            .request(&self.path("/snapshots"), Method::GET, None, None)
            .await?;
        Ok(listed
            .snapshots
            .into_iter()
            .map(|view| Snapshot::new(self.api.clone(), view, self.id.clone()))
            .collect())
    }

    async fn action(&self, verb: &str) -> Result<SandboxView> {
        #[derive(Deserialize)]
        struct Wrapped {
            sandbox: SandboxView,
        }
        self.agent.invalidate().await;
        let wrapped: Wrapped = self
            .api
            .request(&self.path(&format!("/{verb}")), Method::POST, None, None)
            .await?;
        *self.view.write().await = wrapped.sandbox.clone();
        Ok(wrapped.sandbox)
    }

    pub async fn sleep(&self) -> Result<SandboxView> {
        self.action("sleep").await
    }

    pub async fn wake(&self) -> Result<SandboxView> {
        self.action("wake").await
    }

    pub async fn stop(&self) -> Result<SandboxView> {
        self.action("stop").await
    }

    pub async fn start(&self) -> Result<SandboxView> {
        self.action("start").await
    }

    pub async fn rest(&self) -> Result<SandboxView> {
        self.action("rest").await
    }

    /// Open a PTY terminal attached to a fresh shell in the sandbox.
    pub async fn terminal(&self, options: TerminalOptions) -> Result<Terminal> {
        self.agent
            .open_terminal("/_hermitbox/terminal", options)
            .await
    }

    /// Expose a spare port and return its public edge URL.
    pub async fn expose(&self, port: u16) -> Result<String> {
        Ok(self.agent.expose(port).await?.url)
    }

    /// Release a previously exposed spare port.
    pub async fn unexpose(&self, port: u16) -> Result<()> {
        self.agent.unexpose(port).await
    }

    /// Replace sandbox compute with a new network mode (`internet` or `none`), keeping data.
    pub async fn network(&self, mode: NetworkMode) -> Result<SandboxView> {
        self.agent.invalidate().await;
        let next: SandboxView = self
            .api
            .request(
                &self.path("/network"),
                Method::POST,
                Some(json!({ "network": mode })),
                None,
            )
            .await?;
        *self.view.write().await = next.clone();
        Ok(next)
    }

    /// Delete the sandbox and its owned data, returning whether it existed.
    pub async fn delete(&self) -> Result<bool> {
        #[derive(Deserialize)]
        struct Deleted {
            existed: bool,
        }
        self.agent.invalidate().await;
        let response: Deleted = self
            .api
            .request(&self.path(""), Method::DELETE, None, None)
            .await?;
        Ok(response.existed)
    }

    /// List assigned endpoints for this sandbox.
    pub async fn endpoints(&self) -> Result<Vec<SandboxEndpoint>> {
        #[derive(Deserialize)]
        struct Listed {
            endpoints: Vec<SandboxEndpoint>,
        }
        let listed: Listed = self
            .api
            .request(&self.path("/endpoints"), Method::GET, None, None)
            .await?;
        Ok(listed.endpoints)
    }

    /// Stream sandbox logs through the public API without waking a sleeping sandbox.
    pub async fn logs(&self, options: LogsOptions) -> Result<BoxStream<LogRecord>> {
        let mut pairs: Vec<(&str, String)> = vec![("follow", options.follow.to_string())];
        if let Some(since) = options.since {
            pairs.push(("since", since));
        }
        if let Some(tail) = options.tail {
            pairs.push(("tail", tail.to_string()));
        }
        let query = encode_query(pairs.iter().map(|(k, v)| (*k, v.as_str())));
        let response = self
            .api
            .raw(
                &format!("{}?{query}", self.path("/logs")),
                Method::GET,
                None,
                None,
            )
            .await?;
        let mut raw = ndjson_stream::<Value>(response, None);
        let (tx, rx) = mpsc::channel::<Result<LogRecord>>(64);
        tokio::spawn(async move {
            while let Some(item) = raw.next().await {
                let value = match item {
                    Ok(value) => value,
                    Err(error) => {
                        let _ = tx.send(Err(error)).await;
                        return;
                    }
                };
                if let Some(err) = value.get("error") {
                    let code = err
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("log_error");
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Log stream error");
                    let _ = tx.send(Err(HermitboxError::local(code, message))).await;
                    return;
                }
                match serde_json::from_value::<LogRecord>(value) {
                    Ok(record) => {
                        if tx.send(Ok(record)).await.is_err() {
                            return;
                        }
                    }
                    Err(error) => {
                        let _ = tx
                            .send(Err(HermitboxError::local(
                                "decode_error",
                                error.to_string(),
                            )))
                            .await;
                        return;
                    }
                }
            }
        });
        Ok(Box::pin(ReceiverStream(rx)))
    }

    async fn lifetime(&self, body: LifetimeRequest) -> Result<SandboxView> {
        let next: SandboxView = self
            .api
            .request_json(&self.path("/lifetime"), Method::POST, &body, None)
            .await?;
        *self.view.write().await = next.clone();
        Ok(next)
    }

    pub async fn keep_alive(&self, duration: impl Into<DurationSpec>) -> Result<SandboxView> {
        self.lifetime(LifetimeRequest {
            keep_alive: Some(duration.into().to_seconds()?),
            ttl: None,
            idle: None,
        })
        .await
    }

    pub async fn set_ttl(&self, duration: impl Into<DurationSpec>) -> Result<SandboxView> {
        self.lifetime(LifetimeRequest {
            keep_alive: None,
            ttl: Some(duration.into().to_seconds()?),
            idle: None,
        })
        .await
    }

    pub async fn set_idle(&self, duration: impl Into<DurationSpec>) -> Result<SandboxView> {
        self.lifetime(LifetimeRequest {
            keep_alive: None,
            ttl: None,
            idle: Some(duration.into().to_seconds()?),
        })
        .await
    }

    /// Return placement decisions and network egress explanations for this sandbox.
    pub async fn why(&self) -> Result<SandboxExplanations> {
        self.api
            .request(&self.path("/why"), Method::GET, None, None)
            .await
    }

    /// Return the latest node metrics sample for this sandbox.
    pub async fn metrics(&self) -> Result<SandboxMetricsSample> {
        self.api
            .request(&self.path("/metrics"), Method::GET, None, None)
            .await
    }

    /// Return retained minute-granularity metrics samples since RFC 3339 timestamp `since`.
    pub async fn metrics_since(&self, since: &str) -> Result<SandboxMetricsHistory> {
        let query = encode_query([("since", since)]);
        self.api
            .request(
                &format!("{}?{query}", self.path("/metrics")),
                Method::GET,
                None,
                None,
            )
            .await
    }

    /// Stream live metrics samples (`follow: true` by default).
    pub async fn top(&self, options: TopOptions) -> Result<BoxStream<SandboxMetricsSample>> {
        let mut pairs: Vec<(&str, String)> = vec![("follow", options.follow.to_string())];
        if let Some(since) = options.since {
            pairs.push(("since", since));
        }
        let query = encode_query(pairs.iter().map(|(k, v)| (*k, v.as_str())));
        let response = self
            .api
            .raw(
                &format!("{}?{query}", self.path("/metrics/stream")),
                Method::GET,
                None,
                None,
            )
            .await?;
        Ok(ndjson_stream(response, None))
    }

    /// Poll `refresh()` until the sandbox reaches `state`, fails, or `timeout` elapses.
    pub async fn wait_until(
        &self,
        state: SandboxState,
        timeout: Option<DurationSpec>,
    ) -> Result<SandboxView> {
        let secs = match timeout {
            Some(duration) => duration.to_seconds()?,
            None => RUN_TIMEOUT_SECONDS as f64,
        };
        let deadline = Instant::now() + Duration::from_secs_f64(secs);
        let timeout_err =
            || HermitboxError::local("wait_timeout", format!("Sandbox did not reach {state}"));
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(timeout_err());
            }
            let current = tokio::time::timeout(remaining, self.refresh())
                .await
                .map_err(|_| timeout_err())??;
            if current.state == state {
                return Ok(current);
            }
            if current.state == SandboxState::Failed {
                return Err(HermitboxError::local(
                    "sandbox_failed",
                    "Sandbox entered failed state",
                ));
            }
            let sleep_for = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(SECOND_MS / 10));
            if sleep_for.is_zero() {
                return Err(timeout_err());
            }
            tokio::time::sleep(sleep_for).await;
        }
    }

    /// Stream lifecycle events for this sandbox.
    pub async fn events(&self, options: EventsOptions) -> Result<BoxStream<SandboxEvent>> {
        let mut pairs: Vec<(&str, String)> = vec![
            ("stream", "true".to_owned()),
            ("follow", options.follow.to_string()),
        ];
        if let Some(since) = options.since {
            pairs.push(("since", since));
        }
        let query = encode_query(pairs.iter().map(|(k, v)| (*k, v.as_str())));
        let response = self
            .api
            .raw(
                &format!("{}?{query}", self.path("/events")),
                Method::GET,
                None,
                None,
            )
            .await?;
        Ok(ndjson_stream(response, None))
    }
}

fn is_restarting(error: &HermitboxError) -> bool {
    error.code == "not_running"
        || error.code == "transport_error"
        || is_transient_gateway(error.status)
}

fn preview_timeout_error() -> HermitboxError {
    HermitboxError::local(
        "template_not_ready",
        "The template readiness check timed out",
    )
}

async fn with_preview_deadline<T>(
    deadline: Instant,
    fut: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(preview_timeout_error());
    }
    tokio::time::timeout(remaining, fut)
        .await
        .unwrap_or_else(|_| Err(preview_timeout_error()))
}
