// SPDX-License-Identifier: Apache-2.0
//! Git operations inside a sandbox using fixed argument vectors and one-call credential helpers.
//! Secrets never enter a URL, argv, file or repository config, and parsed results retain the raw
//! bounded `RunResult`.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::RwLock;
use url::Url;
use uuid::Uuid;

use crate::agent::{Agent, StartOptions};
use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::generated::api::{Isolation, Sandbox as SandboxView};
use crate::generated::defaults::{GIT_TIMEOUT_SECONDS, RUN_TIMEOUT_SECONDS};
use crate::generated::operations::Command;
use crate::git_proxy::GitBridge;
use crate::run::{CommandStream, RunResult};

const CREDENTIAL_HELPER: &str = r#"credential.helper=!f() { [ "$1" = get ] || return 0; protocol=; host=; while IFS="=" read -r key value; do case "$key" in protocol) protocol=$value;; host) host=$value;; esac; done; [ "$protocol" = "$HERMITBOX_GIT_PROTOCOL" ] && [ "$host" = "$HERMITBOX_GIT_HOST" ] || return 1; printf "%s\n" "username=x-access-token" "password=$HERMITBOX_GIT_TOKEN"; }; f"#;

const UNSET_TRACE_ENV: &[&str] = &[
    "GIT_CURL_VERBOSE",
    "GIT_TRACE_CURL",
    "GIT_TRACE",
    "GIT_TRACE_PACKET",
    "GIT_TRACE_PACK_ACCESS",
    "GIT_TRACE_SETUP",
    "GIT_TRACE_PERFORMANCE",
    "GIT_TRACE2",
    "GIT_TRACE2_EVENT",
    "GIT_TRACE2_PERF",
    "GIT_TRACE2_ENV_VARS",
    "GIT_TRACE2_CONFIG_PARAMS",
    "GIT_TRACE2_BRIEF",
    "GIT_TRACE2_EVENT_BRIEF",
    "GIT_CONFIG_PARAMETERS",
    "GIT_SSL_NO_VERIFY",
    "GIT_SSL_CAINFO",
    "GIT_SSL_CAPATH",
    "GIT_SSL_CERT",
    "GIT_SSL_KEY",
    "GIT_SSL_BACKEND",
    "GIT_HTTP_PROXY_AUTHMETHOD",
    "GIT_HTTP_USER_AGENT",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

/// Parsed Git output paired with the underlying bounded `RunResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitResult<T> {
    pub value: T,
    pub raw: RunResult,
}

/// Options for `Git::clone_repo`.
#[derive(Clone, Default)]
pub struct GitCloneOptions {
    pub path: Option<String>,
    pub branch: Option<String>,
    pub depth: Option<u32>,
    /// One-call HTTPS credential passed to the sandbox's `git` credential helper (never written to
    /// argv or `.git/config`). Because the Git process executes inside the sandbox, prefer
    /// short-lived, repository-scoped tokens when running untrusted workloads.
    pub token: Option<String>,
    pub timeout: Option<DurationSpec>,
}

impl std::fmt::Debug for GitCloneOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitCloneOptions")
            .field("path", &self.path)
            .field("branch", &self.branch)
            .field("depth", &self.depth)
            .field("token", &self.token.as_ref().map(|_| "[redacted]"))
            .field("timeout", &self.timeout)
            .finish()
    }
}

impl GitCloneOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    pub fn branch(mut self, branch: impl Into<String>) -> Self {
        self.branch = Some(branch.into());
        self
    }

    pub fn depth(mut self, depth: u32) -> Self {
        self.depth = Some(depth);
        self
    }

    pub fn token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }

    pub fn timeout(mut self, timeout: impl Into<DurationSpec>) -> Self {
        self.timeout = Some(timeout.into());
        self
    }
}

/// Parsed working-tree status returned by `Git::status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatus {
    pub clean: bool,
    pub entries: Vec<GitStatusEntry>,
}

/// One changed path in `GitStatus`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatusEntry {
    pub status: String,
    pub path: String,
}

/// Options for `Git::diff`.
#[derive(Debug, Clone, Default)]
pub struct GitDiffOptions {
    pub staged: bool,
    pub timeout: Option<DurationSpec>,
}

/// Options for `Git::checkout`.
#[derive(Debug, Clone, Default)]
pub struct GitCheckoutOptions {
    pub create: bool,
    pub timeout: Option<DurationSpec>,
}

/// Author identity for `Git::commit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitAuthor {
    pub name: String,
    pub email: String,
}

/// Options for `Git::commit`.
#[derive(Debug, Clone, Default)]
pub struct GitCommitOptions {
    pub author: Option<GitAuthor>,
    pub timeout: Option<DurationSpec>,
}

/// Options for `Git::push`.
#[derive(Clone, Default)]
pub struct GitPushOptions {
    /// One-call HTTPS credential passed to the sandbox's `git` credential helper (never written to
    /// argv or `.git/config`). Because the Git process executes inside the sandbox, prefer
    /// short-lived, repository-scoped tokens when running untrusted workloads.
    pub token: Option<String>,
    pub remote_url: Option<String>,
    pub timeout: Option<DurationSpec>,
}

impl GitPushOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }

    pub fn remote_url(mut self, url: impl Into<String>) -> Self {
        self.remote_url = Some(url.into());
        self
    }

    pub fn timeout(mut self, timeout: impl Into<DurationSpec>) -> Self {
        self.timeout = Some(timeout.into());
        self
    }
}

impl std::fmt::Debug for GitPushOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitPushOptions")
            .field("token", &self.token.as_ref().map(|_| "[redacted]"))
            .field("remote_url", &self.remote_url)
            .field("timeout", &self.timeout)
            .finish()
    }
}

/// Options for `Git::log`.
#[derive(Debug, Clone, Default)]
pub struct GitLogOptions {
    pub limit: Option<u32>,
    pub timeout: Option<DurationSpec>,
}

/// One commit record returned by `Git::log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitLogEntry {
    pub hash: String,
    pub author: GitAuthor,
    pub at: String,
    pub subject: String,
}

/// Scoped Git handle bound to a sandbox; defaults to working directory `repo`.
#[derive(Clone)]
pub struct Git {
    agent: Agent,
    view: Arc<RwLock<SandboxView>>,
    repo_path: Arc<RwLock<String>>,
    trusted_origin: Arc<RwLock<Option<String>>>,
}

impl std::fmt::Debug for Git {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Git").finish()
    }
}

struct CallOptions<'a> {
    token: Option<&'a str>,
    env: BTreeMap<String, String>,
    root: bool,
    timeout: Option<DurationSpec>,
    credential_url: Option<&'a str>,
}

impl Git {
    pub(crate) fn new(agent: Agent, view: Arc<RwLock<SandboxView>>) -> Self {
        Self {
            agent,
            view,
            repo_path: Arc::new(RwLock::new("repo".to_owned())),
            trusted_origin: Arc::new(RwLock::new(None)),
        }
    }

    async fn isolation(&self) -> Isolation {
        self.view.read().await.isolation
    }

    async fn workdir(&self) -> Option<String> {
        self.view.read().await.workdir.clone()
    }

    async fn call(&self, args: Vec<String>, options: CallOptions<'_>) -> Result<RunResult> {
        let subcommand = args.first().map(String::as_str).unwrap_or("");
        let is_network = matches!(subcommand, "clone" | "push" | "pull");
        let timeout = options.timeout.unwrap_or(if is_network {
            DurationSpec::Seconds(GIT_TIMEOUT_SECONDS as f64)
        } else {
            DurationSpec::Seconds(RUN_TIMEOUT_SECONDS as f64)
        });

        let mut credential_host = String::new();
        let mut effective_remote: Option<String> = None;
        if let Some(token) = options.token {
            if token.contains('\r') || token.contains('\n') || token.contains('\0') {
                return Err(HermitboxError::local(
                    "invalid_git_token",
                    "Git token must be a single line",
                ));
            }
            let Some(remote) = options.credential_url else {
                return Err(HermitboxError::local(
                    "untrusted_git_remote",
                    "Authenticated Git operations require an explicit caller-approved remote URL",
                ));
            };
            if !options.root {
                self.verify_repo_transport_config(timeout.clone()).await?;
            }
            let parsed = Url::parse(remote).map_err(|_| {
                HermitboxError::local(
                    "invalid_git_url",
                    "Git tokens require an HTTPS remote without credentials or query",
                )
            })?;
            if parsed.scheme() != "https"
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err(HermitboxError::local(
                    "invalid_git_url",
                    "Git tokens require an HTTPS remote without credentials or query",
                ));
            }
            credential_host = match parsed.port() {
                Some(port) => format!("{}:{port}", parsed.host_str().unwrap_or("")),
                None => parsed.host_str().unwrap_or("").to_owned(),
            };
            effective_remote = Some(remote.to_owned());
        }

        let bridge = if self.isolation().await == Isolation::Wasm && is_network {
            let remote = match effective_remote.as_deref().or(options.credential_url) {
                Some(url) => url.to_owned(),
                None => self.origin_url(timeout.clone()).await?,
            };
            if remote.starts_with("http:") || remote.starts_with("https:") {
                let workdir = self.workdir().await;
                Some(
                    GitBridge::start(&self.agent, workdir.as_deref(), &remote, timeout.clone())
                        .await?,
                )
            } else {
                None
            }
        } else {
            None
        };

        if let Some(active) = &bridge
            && options.token.is_some()
        {
            credential_host = active.host.clone();
        }

        let mut argv = vec!["env".to_owned()];
        for var in UNSET_TRACE_ENV {
            argv.push("-u".to_owned());
            argv.push((*var).to_owned());
        }
        argv.push("git".to_owned());
        if let Some(active) = &bridge {
            argv.extend(active.args.iter().cloned());
        }
        push_transport_overrides(
            &mut argv,
            effective_remote.as_deref(),
            options.token.is_some(),
            bridge.is_some(),
        );
        if !options.root {
            argv.push("-C".to_owned());
            argv.push(self.repo_path.read().await.clone());
        }
        if options.token.is_some() {
            argv.push("-c".to_owned());
            argv.push(CREDENTIAL_HELPER.to_owned());
        }
        argv.extend(args.iter().cloned());

        let mut env = BTreeMap::new();
        env.insert("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned());
        env.insert("GIT_CONFIG_COUNT".to_owned(), "0".to_owned());
        env.insert("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned());
        env.insert("GIT_CONFIG_GLOBAL".to_owned(), "/dev/null".to_owned());
        for (k, v) in options.env {
            env.insert(k, v);
        }
        if let Some(token) = options.token {
            env.insert(
                "HERMITBOX_GIT_PROTOCOL".to_owned(),
                bridge
                    .as_ref()
                    .map_or("https", |active| active.protocol)
                    .to_owned(),
            );
            env.insert("HERMITBOX_GIT_TOKEN".to_owned(), token.to_owned());
            env.insert("HERMITBOX_GIT_HOST".to_owned(), credential_host);
        }

        let mut start_opts = StartOptions::new().timeout(timeout).env(env);
        if let Some(workdir) = self.workdir().await {
            start_opts = start_opts.cwd(workdir);
        }
        let agent = self.agent.clone();
        let mut stream = CommandStream::start(
            async move { agent.start(Command::Argv(argv), start_opts).await },
            false,
        );
        let outcome = stream.result().await;
        if let Some(active) = bridge {
            let _ = active.close().await;
        }
        let mut raw = outcome?;
        if let Some(token) = options.token
            && !token.is_empty()
        {
            raw.stdout = raw.stdout.replace(token, "[redacted]");
            raw.stderr = raw.stderr.replace(token, "[redacted]");
        }
        if raw.stdout_truncated {
            return Err(HermitboxError::local(
                "git_output_truncated",
                "Git stdout exceeded the capture budget; parsed output is incomplete",
            ));
        }
        if raw.code != Some(0) {
            return Err(HermitboxError::local_with_details(
                "git_failed",
                format!("git {subcommand} failed: {}", raw.stderr),
                json!({ "raw": raw }),
            ));
        }
        Ok(raw)
    }

    async fn verify_repo_transport_config(&self, timeout: DurationSpec) -> Result<()> {
        let raw = Box::pin(self.call(
            vec![
                "config".to_owned(),
                "--local".to_owned(),
                "--includes".to_owned(),
                "--list".to_owned(),
                "--name-only".to_owned(),
            ],
            CallOptions {
                token: None,
                env: BTreeMap::new(),
                root: false,
                timeout: Some(timeout),
                credential_url: None,
            },
        ))
        .await?;
        for line in raw.stdout.lines() {
            let key = line.trim();
            if is_unsafe_repo_config_key(key) {
                return Err(HermitboxError::local(
                    "unsafe_git_config",
                    format!(
                        "Refusing authenticated Git operation with repository transport setting: {key}"
                    ),
                ));
            }
        }
        Ok(())
    }

    async fn origin_url(&self, timeout: DurationSpec) -> Result<String> {
        let raw = Box::pin(self.call(
            vec![
                "remote".to_owned(),
                "get-url".to_owned(),
                "origin".to_owned(),
            ],
            CallOptions {
                token: None,
                env: BTreeMap::new(),
                root: false,
                timeout: Some(timeout),
                credential_url: None,
            },
        ))
        .await?;
        Ok(raw.stdout.trim().to_owned())
    }

    /// Clone `url` into `options.path` (default `"repo"`) and point this handle at it.
    pub async fn clone_repo(
        &self,
        url: &str,
        options: GitCloneOptions,
    ) -> Result<GitResult<String>> {
        if let Some(token) = &options.token
            && (!url.starts_with("https://")
                || token.contains('\r')
                || token.contains('\n')
                || token.contains('\0'))
        {
            return Err(HermitboxError::local(
                "invalid_git_token",
                "Git tokens require HTTPS and a single line",
            ));
        }
        if let Some(depth) = options.depth
            && depth == 0
        {
            return Err(HermitboxError::local(
                "invalid_argument",
                "depth must be a positive integer",
            ));
        }
        if url.starts_with("http:") || url.starts_with("https:") {
            let parsed = Url::parse(url).map_err(|_| {
                HermitboxError::local(
                    "invalid_git_url",
                    "Git URLs cannot contain credentials, queries or fragments",
                )
            })?;
            if !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err(HermitboxError::local(
                    "invalid_git_url",
                    "Git URLs cannot contain credentials, queries or fragments",
                ));
            }
        }
        let path = options.path.unwrap_or_else(|| "repo".to_owned());
        let mut args = vec!["clone".to_owned()];
        if self.isolation().await == Isolation::Wasm {
            args.push(format!(
                "--separate-git-dir=/tmp/.hermitbox-git-{}",
                Uuid::new_v4()
            ));
        }
        if let Some(branch) = options.branch {
            args.push("--branch".to_owned());
            args.push(branch);
        }
        if let Some(depth) = options.depth {
            args.push("--depth".to_owned());
            args.push(depth.to_string());
        }
        args.push("--".to_owned());
        args.push(url.to_owned());
        args.push(path.clone());
        let raw = self
            .call(
                args,
                CallOptions {
                    token: options.token.as_deref(),
                    env: BTreeMap::new(),
                    root: true,
                    timeout: options.timeout,
                    credential_url: Some(url),
                },
            )
            .await?;
        *self.repo_path.write().await = path.clone();
        *self.trusted_origin.write().await = Some(url.to_owned());
        Ok(GitResult { value: path, raw })
    }

    /// Return parsed porcelain status entries and whether the working tree is clean.
    pub async fn status(&self, timeout: Option<DurationSpec>) -> Result<GitResult<GitStatus>> {
        let raw = self
            .call(
                vec![
                    "status".to_owned(),
                    "--porcelain=v1".to_owned(),
                    "-z".to_owned(),
                ],
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout,
                    credential_url: None,
                },
            )
            .await?;
        let fields: Vec<&str> = raw.stdout.split('\0').collect();
        let mut entries = Vec::new();
        let mut idx = 0;
        while idx < fields.len() {
            let field = fields[idx];
            if field.len() >= 3 {
                let status = field[..2].to_owned();
                let path = field[3..].to_owned();
                let renamed = status.contains('R') || status.contains('C');
                entries.push(GitStatusEntry { status, path });
                if renamed {
                    idx += 1;
                }
            }
            idx += 1;
        }
        let clean = entries.is_empty();
        Ok(GitResult {
            value: GitStatus { clean, entries },
            raw,
        })
    }

    /// Return the patch diff (staged when `options.staged` is `true`).
    pub async fn diff(&self, options: GitDiffOptions) -> Result<GitResult<String>> {
        let mut args = vec!["diff".to_owned()];
        if options.staged {
            args.push("--cached".to_owned());
        }
        args.push("--no-ext-diff".to_owned());
        args.push("--no-textconv".to_owned());
        let raw = self
            .call(
                args,
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout: options.timeout,
                    credential_url: None,
                },
            )
            .await?;
        let patch = raw.stdout.clone();
        Ok(GitResult { value: patch, raw })
    }

    /// List local branches, or create a new branch when `name` is `Some`.
    pub async fn branch(
        &self,
        name: Option<&str>,
        timeout: Option<DurationSpec>,
    ) -> Result<GitResult<Vec<String>>> {
        if let Some(branch_name) = name
            && branch_name.starts_with('-')
        {
            return Err(HermitboxError::local(
                "invalid_argument",
                "Invalid branch name",
            ));
        }
        let args = match name {
            Some(branch_name) => vec!["branch".to_owned(), "--".to_owned(), branch_name.to_owned()],
            None => vec!["branch".to_owned(), "--format=%(refname:short)".to_owned()],
        };
        let raw = self
            .call(
                args,
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout,
                    credential_url: None,
                },
            )
            .await?;
        let branches = raw
            .stdout
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect();
        Ok(GitResult {
            value: branches,
            raw,
        })
    }

    /// Checkout a ref or create and switch to a new branch when `options.create` is `true`.
    pub async fn checkout(
        &self,
        ref_name: &str,
        options: GitCheckoutOptions,
    ) -> Result<GitResult<String>> {
        if ref_name.starts_with('-') {
            return Err(HermitboxError::local("invalid_argument", "Invalid ref"));
        }
        let mut args = vec!["checkout".to_owned()];
        if options.create {
            args.push("-b".to_owned());
        }
        args.push(ref_name.to_owned());
        args.push("--".to_owned());
        let raw = self
            .call(
                args,
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout: options.timeout,
                    credential_url: None,
                },
            )
            .await?;
        Ok(GitResult {
            value: ref_name.to_owned(),
            raw,
        })
    }

    /// Stage one or more paths without shell interpolation.
    pub async fn add(
        &self,
        paths: &[&str],
        timeout: Option<DurationSpec>,
    ) -> Result<GitResult<bool>> {
        let mut args = vec!["add".to_owned(), "--".to_owned()];
        args.extend(paths.iter().map(|path| (*path).to_owned()));
        let raw = self
            .call(
                args,
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout,
                    credential_url: None,
                },
            )
            .await?;
        Ok(GitResult { value: true, raw })
    }

    /// Create a commit and return the resulting `HEAD` hash.
    pub async fn commit(
        &self,
        message: &str,
        options: GitCommitOptions,
    ) -> Result<GitResult<String>> {
        let mut env = BTreeMap::new();
        if let Some(author) = options.author {
            env.insert("GIT_AUTHOR_NAME".to_owned(), author.name.clone());
            env.insert("GIT_AUTHOR_EMAIL".to_owned(), author.email.clone());
            env.insert("GIT_COMMITTER_NAME".to_owned(), author.name);
            env.insert("GIT_COMMITTER_EMAIL".to_owned(), author.email);
        }
        let raw = self
            .call(
                vec![
                    "commit".to_owned(),
                    "--no-gpg-sign".to_owned(),
                    "-m".to_owned(),
                    message.to_owned(),
                ],
                CallOptions {
                    token: None,
                    env,
                    root: false,
                    timeout: options.timeout.clone(),
                    credential_url: None,
                },
            )
            .await?;
        let head = self
            .call(
                vec!["rev-parse".to_owned(), "HEAD".to_owned()],
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout: options.timeout,
                    credential_url: None,
                },
            )
            .await?;
        Ok(GitResult {
            value: head.stdout.trim().to_owned(),
            raw,
        })
    }

    /// Push the current branch with an optional one-call HTTPS token.
    ///
    /// When `options.token` is set, the destination URL is taken from `options.remote_url` or the
    /// clone URL pinned in host memory by `clone_repo` / `SandboxOptions::repo`; sandbox-local
    /// `remote.origin.url` is never trusted to scope credentials.
    pub async fn push(&self, options: GitPushOptions) -> Result<GitResult<bool>> {
        let target_url = match options.remote_url {
            Some(url) => Some(url),
            None if options.token.is_some() => Some(
                self.trusted_origin
                    .read()
                    .await
                    .clone()
                    .ok_or_else(|| {
                        HermitboxError::local(
                            "untrusted_git_remote",
                            "Authenticated push requires remote_url or a repository cloned by this handle",
                        )
                    })?,
            ),
            None => None,
        };
        let args = match &target_url {
            Some(url) => vec![
                "push".to_owned(),
                "--".to_owned(),
                url.clone(),
                "HEAD".to_owned(),
            ],
            None => vec!["push".to_owned()],
        };
        let raw = self
            .call(
                args,
                CallOptions {
                    token: options.token.as_deref(),
                    env: BTreeMap::new(),
                    root: false,
                    timeout: options.timeout,
                    credential_url: target_url.as_deref(),
                },
            )
            .await?;
        Ok(GitResult { value: true, raw })
    }

    /// Fast-forward pull from the tracking remote.
    pub async fn pull(&self, timeout: Option<DurationSpec>) -> Result<GitResult<bool>> {
        let raw = self
            .call(
                vec!["pull".to_owned(), "--ff-only".to_owned()],
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout,
                    credential_url: None,
                },
            )
            .await?;
        Ok(GitResult { value: true, raw })
    }

    /// Return recent commit records (default limit 10).
    pub async fn log(&self, options: GitLogOptions) -> Result<GitResult<Vec<GitLogEntry>>> {
        let limit = options.limit.unwrap_or(10);
        if limit == 0 {
            return Err(HermitboxError::local(
                "invalid_argument",
                "limit must be a positive integer",
            ));
        }
        let raw = self
            .call(
                vec![
                    "log".to_owned(),
                    format!("-{limit}"),
                    "--format=%H%x00%an%x00%ae%x00%aI%x00%s%x00".to_owned(),
                ],
                CallOptions {
                    token: None,
                    env: BTreeMap::new(),
                    root: false,
                    timeout: options.timeout,
                    credential_url: None,
                },
            )
            .await?;
        let fields: Vec<&str> = raw.stdout.split('\0').collect();
        let mut entries = Vec::new();
        let mut idx = 0;
        while idx + 4 < fields.len() {
            entries.push(GitLogEntry {
                hash: fields[idx].trim().to_owned(),
                author: GitAuthor {
                    name: fields[idx + 1].to_owned(),
                    email: fields[idx + 2].to_owned(),
                },
                at: fields[idx + 3].to_owned(),
                subject: fields[idx + 4].to_owned(),
            });
            idx += 5;
        }
        Ok(GitResult {
            value: entries,
            raw,
        })
    }
}

const HTTP_TRANSPORT_OVERRIDES: &[(&str, &str)] = &[
    ("followRedirects", "false"),
    ("sslVerify", "true"),
    ("proxy", ""),
    ("extraHeader", ""),
];

fn push_transport_overrides(
    argv: &mut Vec<String>,
    remote_url: Option<&str>,
    authenticated: bool,
    allow_http_bridge: bool,
) {
    for flag in [
        "credential.helper=",
        "remote.origin.proxy=",
        "core.hooksPath=/dev/null",
        "core.fsmonitor=false",
        "maintenance.auto=false",
        "gc.auto=0",
    ] {
        argv.push("-c".to_owned());
        argv.push(flag.to_owned());
    }
    for (key, value) in HTTP_TRANSPORT_OVERRIDES {
        argv.push("-c".to_owned());
        argv.push(format!("http.{key}={value}"));
    }
    if let Some(url) = remote_url {
        for (key, value) in HTTP_TRANSPORT_OVERRIDES {
            argv.push("-c".to_owned());
            argv.push(format!("http.{url}.{key}={value}"));
        }
        argv.push("-c".to_owned());
        argv.push(format!("credential.{url}.helper="));
    }
    if authenticated {
        argv.push("-c".to_owned());
        argv.push("protocol.allow=never".to_owned());
        argv.push("-c".to_owned());
        argv.push("protocol.https.allow=always".to_owned());
        if allow_http_bridge {
            argv.push("-c".to_owned());
            argv.push("protocol.http.allow=always".to_owned());
        }
    }
}

fn is_unsafe_repo_config_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if lower.starts_with("http.")
        || lower.starts_with("url.")
        || lower.starts_with("credential.")
        || lower.starts_with("protocol.")
        || lower.starts_with("include.")
        || lower.starts_with("includeif.")
        || lower == "core.gitproxy"
        || lower == "core.sshcommand"
    {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("remote.") {
        return rest.ends_with(".proxy")
            || rest.ends_with(".pushurl")
            || rest.ends_with(".receivepack")
            || rest.ends_with(".uploadpack");
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsafe_repo_config_keys_are_refused() {
        for bad in [
            "http.proxy",
            "http.sslVerify",
            "http.https://github.com/org/repo.git.sslCAInfo",
            "url.http://attacker.invalid/.insteadOf",
            "credential.helper",
            "credential.https://github.com.helper",
            "protocol.ext.allow",
            "remote.origin.proxy",
            "remote.origin.pushurl",
            "include.path",
            "includeIf.gitdir:/tmp/.path",
            "core.sshCommand",
            "core.gitproxy",
        ] {
            assert!(is_unsafe_repo_config_key(bad), "should refuse {bad}");
        }
        for safe in [
            "core.repositoryformatversion",
            "core.filemode",
            "core.bare",
            "remote.origin.url",
            "remote.origin.fetch",
            "branch.main.remote",
            "branch.main.merge",
            "user.name",
            "user.email",
        ] {
            assert!(!is_unsafe_repo_config_key(safe), "should allow {safe}");
        }
    }

    #[test]
    fn transport_overrides_include_exact_remote_url_and_preserve_default_ca() {
        let mut argv = Vec::new();
        let url = "https://github.com/org/repo.git";
        push_transport_overrides(&mut argv, Some(url), true, false);
        assert!(argv.contains(&"http.sslVerify=true".to_owned()));
        assert!(argv.contains(&"http.proxy=".to_owned()));
        assert!(argv.contains(&format!("http.{url}.sslVerify=true")));
        assert!(argv.contains(&format!("http.{url}.proxy=")));
        assert!(argv.contains(&format!("credential.{url}.helper=")));
        assert!(argv.contains(&"protocol.allow=never".to_owned()));
        assert!(argv.contains(&"protocol.https.allow=always".to_owned()));
        assert!(!argv.contains(&"protocol.http.allow=always".to_owned()));
        // Never assign empty filenames to TLS cert/CA settings, which breaks GnuTLS.
        assert!(!argv.iter().any(|arg| arg.contains("sslCAInfo=")));
        assert!(!argv.iter().any(|arg| arg.contains("sslCAPath=")));
    }
}
