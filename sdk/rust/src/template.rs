// SPDX-License-Identifier: Apache-2.0
//! Local code-template builds using ordinary sandbox files, commands and snapshots. Source paths
//! stay on the caller; durable versions store only a prepared snapshot and plan metadata.

use std::collections::BTreeMap;
use std::path::PathBuf;

use http::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::Hermitbox;
use crate::error::{HermitboxError, Result};
use crate::generated::api::{Guarantee, Isolation};
use crate::generated::defaults::TEMPLATE_STEP_TIMEOUT_SECONDS;
use crate::handles::Sandbox;
use crate::options::SandboxOptions;
use crate::run::{RunOptions, RunResult};
use crate::transport::{Transport, encode_segment};

/// Readiness preview configuration stored with a template version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemplatePreviewSpec {
    pub port: u16,
    pub check: Vec<String>,
}

/// Options for building a reusable template version via `Hermitbox::template`.
#[derive(Debug, Clone)]
pub struct TemplateOptions {
    pub name: String,
    pub from: Option<String>,
    pub isolation: Option<Isolation>,
    pub units: Option<u64>,
    pub user: Option<String>,
    pub require: Option<Vec<Guarantee>>,
    pub files: BTreeMap<String, String>,
    pub preview: Option<TemplatePreviewSpec>,
    pub copy: Vec<(PathBuf, String)>,
    pub run: Vec<String>,
    pub spare_ports: Option<u16>,
    pub env: BTreeMap<String, String>,
    pub workdir: Option<String>,
    pub ready: Option<String>,
    pub start: Option<String>,
}

impl TemplateOptions {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            from: None,
            isolation: None,
            units: None,
            user: None,
            require: None,
            files: BTreeMap::new(),
            preview: None,
            copy: Vec::new(),
            run: Vec::new(),
            spare_ports: None,
            env: BTreeMap::new(),
            workdir: None,
            ready: None,
            start: None,
        }
    }

    pub fn from_image(mut self, image: impl Into<String>) -> Self {
        self.from = Some(image.into());
        self
    }

    pub fn isolation(mut self, isolation: Isolation) -> Self {
        self.isolation = Some(isolation);
        self
    }

    pub fn units(mut self, units: u64) -> Self {
        self.units = Some(units);
        self
    }

    pub fn user(mut self, user: impl Into<String>) -> Self {
        self.user = Some(user.into());
        self
    }

    pub fn require(mut self, guarantees: impl IntoIterator<Item = Guarantee>) -> Self {
        self.require = Some(guarantees.into_iter().collect());
        self
    }

    pub fn file(mut self, path: impl Into<String>, contents: impl Into<String>) -> Self {
        self.files.insert(path.into(), contents.into());
        self
    }

    pub fn copy_path(mut self, local: impl Into<PathBuf>, remote: impl Into<String>) -> Self {
        self.copy.push((local.into(), remote.into()));
        self
    }

    pub fn run_step(mut self, command: impl Into<String>) -> Self {
        self.run.push(command.into());
        self
    }

    pub fn spare_ports(mut self, count: u16) -> Self {
        self.spare_ports = Some(count);
        self
    }

    pub fn env_var(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn workdir(mut self, workdir: impl Into<String>) -> Self {
        self.workdir = Some(workdir.into());
        self
    }

    pub fn ready(mut self, command: impl Into<String>) -> Self {
        self.ready = Some(command.into());
        self
    }

    pub fn start(mut self, command: impl Into<String>) -> Self {
        self.start = Some(command.into());
        self
    }

    pub fn preview(mut self, port: u16, check: Vec<String>) -> Self {
        self.preview = Some(TemplatePreviewSpec { port, check });
        self
    }
}

/// Published template version metadata returned by `Hermitbox::template`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemplateView {
    pub id: String,
    pub name: String,
    pub version: u64,
    pub snapshot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
}

/// Handle to a built template version that can rebuild a newer immutable version from the same
/// local options.
#[derive(Clone)]
pub struct Template {
    client: Hermitbox,
    options: TemplateOptions,
    view: TemplateView,
}

impl std::fmt::Debug for Template {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Template")
            .field("view", &self.view)
            .finish()
    }
}

impl Template {
    pub fn id(&self) -> &str {
        &self.view.id
    }

    pub fn name(&self) -> &str {
        &self.view.name
    }

    pub fn version(&self) -> u64 {
        self.view.version
    }

    pub fn view(&self) -> &TemplateView {
        &self.view
    }

    /// Build a new immutable template version from the same local options.
    pub async fn rebuild(&self) -> Result<Self> {
        self.client.template(self.options.clone()).await
    }
}

fn step_failed(result: &RunResult) -> HermitboxError {
    let ended = if result.timed_out {
        format!("timed out after {} ms", result.duration_ms)
    } else if let Some(code) = result.code {
        format!("exit {code}")
    } else {
        "ended by a signal".to_owned()
    };
    HermitboxError::local(
        "template_failed",
        format!("Template command failed ({ended}): {}", result.stderr),
    )
}

async fn prepare_template(sandbox: &Sandbox, options: &TemplateOptions) -> Result<()> {
    for (path, contents) in &options.files {
        if let Some((parent, _)) = path.rsplit_once('/')
            && !parent.is_empty()
        {
            sandbox.files().mkdir(parent).await?;
        }
        sandbox.write(path, contents.as_str()).await?;
    }
    for (local, remote) in &options.copy {
        let meta = std::fs::symlink_metadata(local)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if meta.is_dir() {
            sandbox.files().upload_dir(local, remote, None).await?;
        } else {
            sandbox.files().upload(local, remote, None).await?;
        }
    }
    let limit = sandbox.exec_limit_seconds().await?;
    let timeout = match limit {
        Some(cap) => cap.min(TEMPLATE_STEP_TIMEOUT_SECONDS),
        None => TEMPLATE_STEP_TIMEOUT_SECONDS,
    };
    for command in options.run.iter().chain(options.ready.iter()) {
        let result = sandbox
            .run_with(command.as_str(), RunOptions::new().timeout(timeout))
            .await?;
        if result.code != Some(0) {
            return Err(step_failed(&result));
        }
    }
    Ok(())
}

pub(crate) async fn build_template(
    client: &Hermitbox,
    api: &Transport,
    options: TemplateOptions,
) -> Result<Template> {
    let mut create_opts = SandboxOptions::new();
    create_opts.make.image = options.from.clone();
    create_opts.make.isolation = options.isolation;
    create_opts.make.units = options.units;
    create_opts.make.user = options.user.clone();
    create_opts.make.require = options.require.clone();
    if !options.env.is_empty() {
        create_opts.make.env = Some(options.env.clone());
    }
    create_opts.make.spare_ports = options.spare_ports.map(u64::from);
    create_opts.make.workdir = options.workdir.clone();

    let sandbox = client.create_sandbox(create_opts).await?;
    let build_outcome = async {
        prepare_template(&sandbox, &options).await?;
        let snapshot = sandbox.snapshot().await?;
        sandbox.stop().await?;
        let plan = build_plan_json(&options);
        let mut body = serde_json::Map::new();
        body.insert(
            "snapshot".to_owned(),
            Value::String(snapshot.id().to_owned()),
        );
        if let Some(start) = &options.start {
            body.insert("start".to_owned(), Value::String(start.clone()));
        }
        if let Some(preview) = &options.preview {
            body.insert(
                "preview".to_owned(),
                serde_json::to_value(preview)
                    .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?,
            );
        }
        body.insert("plan".to_owned(), plan);
        let view: TemplateView = api
            .request(
                &format!("/v1/templates/{}/versions", encode_segment(&options.name)),
                Method::POST,
                Some(Value::Object(body)),
                None,
            )
            .await?;
        Ok(view)
    }
    .await;

    match build_outcome {
        Ok(view) => Ok(Template {
            client: client.clone(),
            options,
            view,
        }),
        Err(error) => {
            let _ = sandbox.delete().await;
            Err(error)
        }
    }
}

fn build_plan_json(options: &TemplateOptions) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("name".to_owned(), Value::String(options.name.clone()));
    if let Some(from) = &options.from {
        map.insert("from".to_owned(), Value::String(from.clone()));
    }
    if let Some(isolation) = options.isolation {
        map.insert("isolation".to_owned(), json!(isolation));
    }
    if let Some(units) = options.units {
        map.insert("units".to_owned(), Value::from(units));
    }
    if let Some(user) = &options.user {
        map.insert("user".to_owned(), Value::String(user.clone()));
    }
    if let Some(require) = &options.require {
        map.insert("require".to_owned(), json!(require));
    }
    if !options.run.is_empty() {
        map.insert("run".to_owned(), json!(options.run));
    }
    if let Some(spare_ports) = options.spare_ports {
        map.insert("sparePorts".to_owned(), Value::from(spare_ports));
    }
    if !options.env.is_empty() {
        map.insert("env".to_owned(), json!(options.env));
    }
    if let Some(workdir) = &options.workdir {
        map.insert("workdir".to_owned(), Value::String(workdir.clone()));
    }
    if let Some(ready) = &options.ready {
        map.insert("ready".to_owned(), Value::String(ready.clone()));
    }
    if let Some(start) = &options.start {
        map.insert("start".to_owned(), Value::String(start.clone()));
    }
    Value::Object(map)
}
