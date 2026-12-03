// SPDX-License-Identifier: Apache-2.0
//! Transient guest loopback HTTP bridge for wasm Git operations. Configuration rewrites live
//! only in a single command's argv; the repository keeps its original HTTPS origin.

use std::collections::BTreeMap;

use futures_util::StreamExt;
use url::Url;
use uuid::Uuid;

use crate::agent::{Agent, Process, StartOptions};
use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::generated::defaults::{CAPTURE_BYTES, GIT_PROXY_SOURCE, GUEST_FRAME_BYTES};
use crate::generated::operations::Command;
use crate::stream::StreamName;

pub(crate) struct GitBridge {
    pub(crate) host: String,
    pub(crate) protocol: &'static str,
    pub(crate) args: Vec<String>,
    process: Process,
}

impl GitBridge {
    pub(crate) async fn start(
        agent: &Agent,
        workdir: Option<&str>,
        remote_url: &str,
        timeout: DurationSpec,
    ) -> Result<Self> {
        let parsed = Url::parse(remote_url)
            .map_err(|_| HermitboxError::local("invalid_url", "Invalid Git remote URL"))?;
        let origin = parsed.origin().ascii_serialization();
        let nonce = Uuid::new_v4().simple().to_string();
        let mut env = BTreeMap::new();
        env.insert("HERMITBOX_PROXY_ORIGIN".to_owned(), origin.clone());
        env.insert("HERMITBOX_PROXY_NONCE".to_owned(), nonce.clone());
        env.insert(
            "HERMITBOX_PROXY_MAX_BODY".to_owned(),
            GUEST_FRAME_BYTES.to_string(),
        );
        let mut options = StartOptions::new().timeout(timeout).env(env);
        if let Some(dir) = workdir {
            options = options.cwd(dir);
        }
        let process = agent
            .start(
                Command::Argv(vec![
                    "node".to_owned(),
                    "-e".to_owned(),
                    GIT_PROXY_SOURCE.to_owned(),
                ]),
                options,
            )
            .await?;

        let port = match read_bridge_port(&process).await {
            Ok(port) => port,
            Err(error) => {
                if process.view().running {
                    let _ = process.kill().await;
                }
                return Err(error);
            }
        };
        let host = format!("127.0.0.1:{port}");
        let base = format!("http://{host}/{nonce}/");
        Ok(Self {
            host,
            protocol: "http",
            args: vec![
                "-c".to_owned(),
                format!("url.{base}.insteadOf={origin}/"),
                "-c".to_owned(),
                "credential.useHttpPath=true".to_owned(),
            ],
            process,
        })
    }

    pub(crate) async fn close(self) -> Result<()> {
        if let Err(error) = self.process.kill().await
            && self.process.wait().await?.code.is_none()
        {
            return Err(error);
        }
        let _ = self.process.wait().await;
        Ok(())
    }
}

async fn read_bridge_port(process: &Process) -> Result<u16> {
    let mut stream = process.stream().await?;
    let mut text = String::new();
    while let Some(item) = stream.next().await {
        let chunk = item?;
        if chunk.stream == StreamName::Stderr {
            return Err(HermitboxError::local(
                "git_proxy_failed",
                "Git HTTP bridge failed to start",
            ));
        }
        text.push_str(&chunk.data);
        if text.len() > CAPTURE_BYTES {
            return Err(HermitboxError::local(
                "git_proxy_failed",
                "Git HTTP bridge output exceeded its budget",
            ));
        }
        if let Some(rest) = text.split("HERMITBOX_GIT_PROXY_READY ").nth(1)
            && let Some((port_str, _)) = rest.split_once('\n')
            && let Ok(port) = port_str.trim().parse::<u16>()
        {
            return Ok(port);
        }
    }
    Err(HermitboxError::local(
        "git_proxy_failed",
        "Git HTTP bridge exited before listening",
    ))
}
