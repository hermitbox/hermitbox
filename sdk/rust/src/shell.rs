// SPDX-License-Identifier: Apache-2.0
//! Persistent pipe-shell handle. The sandbox agent serializes commands and owns framing.

use std::collections::BTreeMap;

use http::Method;
use serde_json::json;

use crate::agent::Agent;
use crate::duration::DurationSpec;
use crate::error::Result;
use crate::generated::defaults::RUN_TIMEOUT_SECONDS;
use crate::run::RunResult;
use crate::transport::encode_segment;

/// Options for opening a persistent `Shell` session.
#[derive(Debug, Clone, Default)]
pub struct ShellOptions {
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
}

impl ShellOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn env(mut self, env: BTreeMap<String, String>) -> Self {
        self.env = env;
        self
    }

    pub fn env_var(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }
}

/// Persistent shell session inside a sandbox that preserves working directory and variables.
#[derive(Debug, Clone)]
pub struct Shell {
    agent: Agent,
    id: String,
}

impl Shell {
    pub(crate) fn new(agent: Agent, id: String) -> Self {
        Self { agent, id }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// Run a command in this shell using the default command timeout.
    pub async fn run(&self, command: &str) -> Result<RunResult> {
        self.run_with(command, None).await
    }

    /// Run a command in this shell with an optional timeout override.
    pub async fn run_with(
        &self,
        command: &str,
        timeout: Option<DurationSpec>,
    ) -> Result<RunResult> {
        let secs = match timeout {
            Some(duration) => duration.to_seconds()?,
            None => RUN_TIMEOUT_SECONDS as f64,
        };
        self.agent
            .request_v2(
                &format!("/_hermitbox/shells/{}/run", encode_segment(&self.id)),
                Method::POST,
                Some(json!({ "command": command, "timeout": secs })),
            )
            .await
    }

    /// Close and terminate this shell session.
    pub async fn close(&self) -> Result<()> {
        self.agent
            .request_v2_empty(
                &format!("/_hermitbox/shells/{}", encode_segment(&self.id)),
                Method::DELETE,
                None,
            )
            .await
    }
}
