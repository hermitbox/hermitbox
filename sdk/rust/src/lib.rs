// SPDX-License-Identifier: Apache-2.0
//! Hermitbox public sandbox SDK for Rust.
//!
//! Creates and manages sandboxes, streams command output, transfers files, builds templates,
//! snapshots and forks over the Hermitbox public API and direct sandbox agent. Never links or
//! depends on `hermitboxd` or `hermitbox-agent`.
//!
//! Parts (`src/`): `error.rs` owns `HermitboxError`; `duration.rs` parses contract durations;
//! `client_config.rs` reads saved installer credentials; `trace.rs` propagates W3C trace context;
//! `transport.rs` owns private HTTP and NDJSON streaming; `stream.rs` owns UTF-8 output decoding,
//! chunk framing and bounded capture; `agent.rs` owns agent tokens, processes and terminals;
//! `run.rs` owns eager command observation; `options.rs` owns sandbox option and filter builders;
//! `handles.rs` owns sandbox and snapshot handles; `files.rs` and `local_files.rs` own binary and
//! disk file transfers; `git.rs` and `git_proxy.rs` own Git operations; `shell.rs` owns persistent
//! shells; `kernels.rs` owns language kernels; `tools.rs` owns browser, desktop, SSH and mounts;
//! `template.rs` owns local template builds; `webhook.rs` owns webhook handles; `logs.rs` owns log
//! decoding; `generated.rs` holds generated wire models and contract constants.

mod agent;
mod client_config;
mod duration;
mod error;
mod files;
pub mod generated;
mod git;
mod git_proxy;
mod handles;
mod kernels;
mod local_files;
mod logs;
mod options;
mod run;
mod shell;
mod stream;
mod template;
mod tools;
mod trace;
mod transport;
mod webhook;

use std::time::Duration;

use http::{Method, StatusCode};
use reqwest::Client;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

pub use crate::agent::{
    AgentSocket, PortWaitMode, PortWaitOptions, Process, ProcessStdin, StartOptions, StdinInput,
    Terminal, TerminalOptions, TerminalStdin, WsConnection,
};
pub use crate::client_config::{
    ClientConfig, client_config_candidates_with, client_config_path, client_config_path_with,
    parse_client_config, read_client_config, read_client_config_with,
};
pub use crate::duration::{DurationSpec, seconds};
pub use crate::error::{HermitboxError, Result};
pub use crate::files::{FileData, FileUrlGrant, FileUrlMethod, Files, GrepMatch, SyncResult};
pub use crate::generated::agent::{
    BrowserEngine, KernelEvent, KernelLanguage, KernelView, MountView, ToolAccess,
};
pub use crate::generated::api::{
    EventId, FileInfo, GenericSandboxEvent, Guarantee, Isolation, LifetimeRequest, MakeRequest,
    MakeRequestEgress, MakeRequestEgressAddresses, MakeRequestMount, MakeRequestPort,
    MakeRequestResources, MakeRequestRestart, MakeRequestStorage, NetworkCoverage, NetworkMode,
    NetworkOutcome, NetworkService, PortAudience, PortFront, PortProtocol, Project,
    ProjectDefaults, ProjectLimits, ProjectState, ProjectUsage, RequiredTool, RestartPolicy,
    Sandbox as SandboxView, SandboxBackend, SandboxEndpoint, SandboxEngine, SandboxEvent,
    SandboxExplanations, SandboxMetrics, SandboxMetricsHistory, SandboxMetricsHistorySample,
    SandboxMetricsSample, SandboxState, SandboxToken, SandboxWokenData, SandboxWokenEvent,
    ServiceKind, Snapshot as SnapshotView, WakeSource, WakeTier,
};
pub use crate::generated::operations::{
    AgentEvent, AgentExposed, AgentLogChunk, AgentLogFrame, AgentProcess, AgentResult, AgentStart,
    Command, ExecEvent, ExecRequest, LogStreamKind, SshAddress, SshRegister, SshTransport,
    TemplateVersionRequest, Webhook as WebhookView, WebhookCreated, WebhookKind, WebhookRequest,
};
pub use crate::git::{
    Git, GitAuthor, GitCheckoutOptions, GitCloneOptions, GitCommitOptions, GitDiffOptions,
    GitLogEntry, GitLogOptions, GitPushOptions, GitResult, GitStatus, GitStatusEntry,
};
pub use crate::handles::{Sandbox, Snapshot};
pub use crate::kernels::{
    Kernel, KernelCompletion, KernelError, KernelOptions, KernelResult, KernelRunOptions,
    RichKernelEvent,
};
pub use crate::local_files::ProgressCallback;
pub use crate::logs::{LogRecord, LogsOptions, decode_log_frames};
pub use crate::options::{EventsOptions, SandboxFilters, SandboxOptions, TopOptions};
pub use crate::run::{CommandStream, RunOptions, RunResult};
pub use crate::shell::{Shell, ShellOptions};
pub use crate::stream::{Chunk, StreamName};
pub use crate::template::{Template, TemplateOptions, TemplatePreviewSpec, TemplateView};
pub use crate::tools::{Browser, Desktop, Ssh, SshAccess};
pub use crate::transport::{BoxStream, ByteStream, ndjson_from_bytes, ndjson_stream};
pub use crate::webhook::Webhook;

use crate::client_config::resolve_credentials;
use crate::git::GitCloneOptions as CloneOpts;
use crate::options::make_options;
use crate::template::build_template;
use crate::transport::{Transport, build_http_client, encode_query, encode_segment};

/// Configuration for `Hermitbox::with_options`.
#[derive(Default)]
pub struct HermitboxOptions {
    pub url: Option<String>,
    pub key: Option<String>,
    pub timeout: Option<Duration>,
    pub client: Option<Client>,
}

impl std::fmt::Debug for HermitboxOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HermitboxOptions")
            .field("url", &self.url)
            .field("key", &self.key.as_ref().map(|_| "[redacted]"))
            .field("timeout", &self.timeout)
            .finish()
    }
}

impl HermitboxOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn url(mut self, url: impl Into<String>) -> Self {
        self.url = Some(url.into());
        self
    }

    pub fn key(mut self, key: impl Into<String>) -> Self {
        self.key = Some(key.into());
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    pub fn client(mut self, client: Client) -> Self {
        self.client = Some(client);
        self
    }
}

/// Hermitbox API client. Cheaply cloneable; shares the underlying HTTP connection pool.
#[derive(Clone)]
pub struct Hermitbox {
    http: Transport,
}

impl std::fmt::Debug for Hermitbox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hermitbox")
            .field("http", &self.http)
            .finish()
    }
}

impl Hermitbox {
    /// Connect using `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`, falling back to the credentials
    /// saved by the installer (`hermitbox/client.json`).
    pub fn new() -> Result<Self> {
        Self::with_options(HermitboxOptions::default())
    }

    /// Connect with an explicit API URL and project key.
    pub fn connect(url: impl Into<String>, key: impl Into<String>) -> Result<Self> {
        Self::with_options(HermitboxOptions::new().url(url).key(key))
    }

    /// Connect with explicit options (URL, key, timeout or custom `reqwest::Client`).
    pub fn with_options(options: HermitboxOptions) -> Result<Self> {
        let (url, key) = resolve_credentials(options.url, options.key)?;
        let client = match options.client {
            Some(client) => client,
            None => build_http_client(options.timeout)?,
        };
        Ok(Self {
            http: Transport::new(url, key, client),
        })
    }

    /// Create a sandbox on the host's default tier with default options.
    pub async fn sandbox(&self) -> Result<Sandbox> {
        self.create_sandbox(SandboxOptions::default()).await
    }

    /// Connect to an existing sandbox by ID, waking it if sleeping or resting.
    pub async fn get_sandbox(&self, id: &str) -> Result<Sandbox> {
        self.get_sandbox_with(id, true).await
    }

    /// Connect to an existing sandbox by ID, controlling whether a sleeping or resting sandbox wakes.
    pub async fn get_sandbox_with(&self, id: &str, wake: bool) -> Result<Sandbox> {
        let view: SandboxView = self
            .http
            .request(
                &format!("/v1/sandboxes/{}", encode_segment(id)),
                Method::GET,
                None,
                None,
            )
            .await?;
        let sandbox = Sandbox::new(self.http.clone(), view);
        if wake
            && matches!(
                sandbox.state().await,
                SandboxState::Sleeping | SandboxState::Resting
            )
        {
            sandbox.wake().await?;
        }
        Ok(sandbox)
    }

    /// Look up an existing sandbox by its unique project name, waking it if sleeping or resting.
    pub async fn sandbox_by_name(&self, name: &str) -> Result<Sandbox> {
        self.sandbox_by_name_with(name, true).await
    }

    /// Look up an existing sandbox by its unique project name with explicit wake behavior.
    pub async fn sandbox_by_name_with(&self, name: &str, wake: bool) -> Result<Sandbox> {
        self.create_sandbox(SandboxOptions::new().name(name).wake(wake))
            .await
    }

    /// Create a sandbox with options (or look up by name when only `name` and optional `wake` are set).
    pub async fn create_sandbox(&self, mut options: SandboxOptions) -> Result<Sandbox> {
        if options.is_name_lookup_only() {
            let name = options.make.name.as_deref().unwrap_or_default();
            let matches = self.sandboxes(SandboxFilters::new().name(name)).await?;
            let Some(sandbox) = matches.into_iter().next() else {
                return Err(HermitboxError::new(
                    Some(StatusCode::NOT_FOUND),
                    "not_found",
                    "No sandbox with that name",
                    None,
                    None,
                ));
            };
            if options.wake.unwrap_or(true)
                && matches!(
                    sandbox.state().await,
                    SandboxState::Sleeping | SandboxState::Resting
                )
            {
                sandbox.wake().await?;
            }
            return Ok(sandbox);
        }

        if options.repo.is_some()
            && options.make.image.is_none()
            && options.make.template.is_none()
            && options.make.snapshot.is_none()
            && matches!(options.make.isolation, None | Some(Isolation::Container))
        {
            let project = self.project().await?;
            if let Some(defaults) = project.defaults {
                let effective = options.make.isolation.unwrap_or(defaults.isolation);
                if effective == Isolation::Container {
                    options.make.image = Some(defaults.repo_image);
                } else if effective == Isolation::Wasm {
                    add_git_package(&mut options.make.packages);
                }
            }
        }
        if options.repo.is_some() && options.make.isolation == Some(Isolation::Wasm) {
            add_git_package(&mut options.make.packages);
        }

        let repo = options.repo.take();
        let branch = options.branch.take();
        let token = options.token.take();
        let has_template = options.make.template.is_some();
        let start_preview = options.make.start != Some(false);
        let key = options
            .idempotency_key
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let body = make_options(&options)?;
        let view: SandboxView = self
            .http
            .request_json("/v1/sandboxes", Method::POST, &body, Some(&key))
            .await?;
        let has_preview = view.template_preview.is_some();
        let sandbox = Sandbox::new(self.http.clone(), view);

        if let Some(repo_url) = repo {
            let clone_opts = CloneOpts {
                path: None,
                branch,
                depth: None,
                token,
                timeout: None,
            };
            if let Err(error) = sandbox.git().clone_repo(&repo_url, clone_opts).await {
                return Err(error.with_sandbox_context(sandbox.id()));
            }
        }
        if has_template
            && start_preview
            && has_preview
            && let Err(error) = sandbox.prepare_preview(None).await
        {
            return Err(error.with_sandbox_context(sandbox.id()));
        }
        Ok(sandbox)
    }

    /// List sandboxes in this project, optionally filtered by name, state and labels.
    pub async fn sandboxes(&self, filters: SandboxFilters) -> Result<Vec<Sandbox>> {
        #[derive(Deserialize)]
        struct Listed {
            sandboxes: Vec<SandboxView>,
        }
        let mut pairs: Vec<(&str, String)> = Vec::new();
        if let Some(labels) = filters.labels {
            let encoded = serde_json::to_string(&labels)
                .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
            pairs.push(("labels", encoded));
        }
        if let Some(state) = filters.state {
            pairs.push(("state", state.as_str().to_owned()));
        }
        if let Some(name) = filters.name {
            pairs.push(("name", name));
        }
        let path = if pairs.is_empty() {
            "/v1/sandboxes".to_owned()
        } else {
            let query = encode_query(pairs.iter().map(|(k, v)| (*k, v.as_str())));
            format!("/v1/sandboxes?{query}")
        };
        let listed: Listed = self.http.request(&path, Method::GET, None, None).await?;
        Ok(listed
            .sandboxes
            .into_iter()
            .map(|view| Sandbox::new(self.http.clone(), view))
            .collect())
    }

    /// Build a local code template on a node and register an immutable version.
    pub async fn template(&self, options: TemplateOptions) -> Result<Template> {
        build_template(self, &self.http, options).await
    }

    /// List template versions in this project.
    pub async fn templates(&self) -> Result<Vec<Value>> {
        #[derive(Deserialize)]
        struct Listed {
            templates: Vec<Value>,
        }
        let listed: Listed = self
            .http
            .request("/v1/templates", Method::GET, None, None)
            .await?;
        Ok(listed.templates)
    }

    /// Register a lifecycle webhook and return a handle holding its creation-only secret.
    pub async fn webhook(&self, options: WebhookRequest) -> Result<Webhook> {
        let created: WebhookCreated = self
            .http
            .request_json("/v1/webhooks", Method::POST, &options, None)
            .await?;
        let view = WebhookView {
            created_at: created.created_at,
            id: created.id,
            kinds: created.kinds,
            url: created.url,
        };
        Ok(Webhook::new(self.http.clone(), view, created.secret))
    }

    /// List webhook registrations without their signing secrets.
    pub async fn webhooks(&self) -> Result<Vec<WebhookView>> {
        #[derive(Deserialize)]
        struct Listed {
            webhooks: Vec<WebhookView>,
        }
        let listed: Listed = self
            .http
            .request("/v1/webhooks", Method::GET, None, None)
            .await?;
        Ok(listed.webhooks)
    }

    /// Read project usage, limits and host defaults.
    pub async fn project(&self) -> Result<Project> {
        self.http
            .request("/v1/project", Method::GET, None, None)
            .await
    }

    /// Create a sandbox from `image`, run `command`, and always delete the sandbox afterwards,
    /// including if the caller cancels or times out the returned future.
    pub async fn run(
        &self,
        image: impl Into<String>,
        command: impl Into<Command>,
        options: RunOptions,
    ) -> Result<RunResult> {
        let client = self.clone();
        let image = image.into();
        let command = command.into();
        let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let sandbox = client
                .create_sandbox(SandboxOptions::new().image(image))
                .await?;
            let outcome = match futures_util::future::select(
                std::pin::pin!(cancel_rx),
                std::pin::pin!(sandbox.run_with(command, options)),
            )
            .await
            {
                futures_util::future::Either::Left(_) => Err(HermitboxError::local(
                    "cancelled",
                    "One-shot command was cancelled",
                )),
                futures_util::future::Either::Right((result, _)) => result,
            };
            let _ = sandbox.delete().await;
            outcome
        });
        let _cancel_guard = cancel_tx;
        handle.await.unwrap_or_else(|_| {
            Err(HermitboxError::local(
                "exec_interrupted",
                "One-shot command task terminated unexpectedly",
            ))
        })
    }
}

fn add_git_package(packages: &mut Option<Vec<String>>) {
    let list = packages.get_or_insert_with(Vec::new);
    if !list.iter().any(|pkg| pkg == "git") {
        list.push("git".to_owned());
    }
}
