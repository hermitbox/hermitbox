// SPDX-License-Identifier: Apache-2.0
//! Binary file operations on a sandbox. Streams through the sandbox agent while running and
//! through the node's persistent data endpoint while compute is stopped.

use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use futures_util::StreamExt;
use http::{Method, StatusCode};
use reqwest::Body;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{RwLock, mpsc};
use tokio_tungstenite::tungstenite::Message;

use crate::agent::Agent;
use crate::error::{HermitboxError, Result};
use crate::generated::api::{FileInfo, Sandbox as SandboxView, SandboxState};
use crate::local_files::{self, ProgressCallback};
use crate::transport::{
    BoxStream, ByteStream, ReceiverStream, Transport, encode_query, encode_segment,
};

/// Input data accepted by `Files::write` and `Sandbox::write`.
pub enum FileData {
    Bytes(Bytes),
    Stream(ByteStream),
}

impl From<&str> for FileData {
    fn from(value: &str) -> Self {
        Self::Bytes(Bytes::copy_from_slice(value.as_bytes()))
    }
}

impl From<String> for FileData {
    fn from(value: String) -> Self {
        Self::Bytes(Bytes::from(value.into_bytes()))
    }
}

impl From<&[u8]> for FileData {
    fn from(value: &[u8]) -> Self {
        Self::Bytes(Bytes::copy_from_slice(value))
    }
}

impl From<Vec<u8>> for FileData {
    fn from(value: Vec<u8>) -> Self {
        Self::Bytes(Bytes::from(value))
    }
}

impl From<Bytes> for FileData {
    fn from(value: Bytes) -> Self {
        Self::Bytes(value)
    }
}

impl From<ByteStream> for FileData {
    fn from(value: ByteStream) -> Self {
        Self::Stream(value)
    }
}

/// HTTP method for a single-operation presigned file URL grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FileUrlMethod {
    #[serde(rename = "GET")]
    Get,
    #[serde(rename = "PUT")]
    Put,
}

/// Short-lived direct URL grant for one file download or upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileUrlGrant {
    pub url: String,
    pub expires_at: i64,
}

/// One matching line returned by `Files::grep`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrepMatch {
    pub path: String,
    pub line: u64,
    pub text: String,
}

/// Summary returned by `Files::sync` / `Sandbox::sync`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SyncResult {
    pub uploaded: Vec<String>,
    pub unchanged: Vec<String>,
}

/// Persistent file handle for a sandbox.
#[derive(Clone)]
pub struct Files {
    api: Transport,
    id: String,
    agent: Agent,
    view: Arc<RwLock<SandboxView>>,
}

impl std::fmt::Debug for Files {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Files").field("id", &self.id).finish()
    }
}

impl Files {
    pub(crate) fn new(
        api: Transport,
        id: String,
        agent: Agent,
        view: Arc<RwLock<SandboxView>>,
    ) -> Self {
        Self {
            api,
            id,
            agent,
            view,
        }
    }

    async fn is_running(&self) -> bool {
        self.view.read().await.state == SandboxState::Running
    }

    fn node_path(&self, operation: &str, path: &str) -> String {
        format!(
            "/v1/sandboxes/{}/data/{operation}?{}",
            encode_segment(&self.id),
            encode_query([("path", path)])
        )
    }

    /// Write string, bytes or a byte stream to `path` inside persistent storage.
    pub async fn write(&self, path: &str, data: impl Into<FileData>) -> Result<()> {
        let body = match data.into() {
            FileData::Bytes(bytes) => Body::from(bytes),
            FileData::Stream(stream) => Body::wrap_stream(stream),
        };
        if self.is_running().await {
            let url = format!(
                "/_hermitbox/files/content?{}",
                encode_query([("path", path)])
            );
            let _ = self
                .agent
                .raw(&url, Method::PUT, Some(body), Vec::new(), None)
                .await?;
            return Ok(());
        }
        let _ = self
            .api
            .transfer(&self.node_path("content", path), Method::PUT, Some(body))
            .await?;
        Ok(())
    }

    /// Stream raw bytes from `path` without buffering the whole file in memory.
    pub async fn read_stream(&self, path: &str) -> Result<ByteStream> {
        let response = if self.is_running().await {
            let url = format!(
                "/_hermitbox/files/content?{}",
                encode_query([("path", path)])
            );
            self.agent
                .raw(&url, Method::GET, None, Vec::new(), None)
                .await?
        } else {
            self.api
                .transfer(&self.node_path("content", path), Method::GET, None)
                .await?
        };
        let stream = response.bytes_stream().map(|item| {
            item.map_err(|error| HermitboxError::local("file_interrupted", error.to_string()))
        });
        Ok(Box::pin(stream))
    }

    /// Read all bytes from `path`.
    pub async fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        let mut stream = self.read_stream(path).await?;
        let mut out = Vec::new();
        while let Some(chunk) = stream.next().await {
            out.extend_from_slice(&chunk?);
        }
        Ok(out)
    }

    /// Read UTF-8 text from `path`.
    pub async fn read(&self, path: &str) -> Result<String> {
        let bytes = self.read_bytes(path).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// List directory entries at `path` (use `"."` for the data root).
    pub async fn list(&self, path: &str) -> Result<Vec<FileInfo>> {
        #[derive(Deserialize)]
        struct Listed {
            files: Vec<FileInfo>,
        }
        let listed: Listed = if self.is_running().await {
            let url = format!("/_hermitbox/files/list?{}", encode_query([("path", path)]));
            self.agent.request(&url, Method::GET, None, None).await?
        } else {
            let response = self
                .api
                .transfer(&self.node_path("list", path), Method::GET, None)
                .await?;
            response
                .json()
                .await
                .map_err(|error| HermitboxError::local("decode_error", error.to_string()))?
        };
        Ok(listed.files)
    }

    /// Read metadata for a file or directory at `path`.
    pub async fn stat(&self, path: &str) -> Result<FileInfo> {
        if self.is_running().await {
            let url = format!("/_hermitbox/files/stat?{}", encode_query([("path", path)]));
            return self.agent.request(&url, Method::GET, None, None).await;
        }
        let response = self
            .api
            .transfer(&self.node_path("stat", path), Method::GET, None)
            .await?;
        response
            .json()
            .await
            .map_err(|error| HermitboxError::local("decode_error", error.to_string()))
    }

    /// Return `true` if `path` exists without following symlinks.
    pub async fn exists(&self, path: &str) -> Result<bool> {
        match self.stat(path).await {
            Ok(_) => Ok(true),
            Err(error) if error.status == Some(StatusCode::NOT_FOUND) => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// Create directories at `path`.
    pub async fn mkdir(&self, path: &str) -> Result<()> {
        self.agent
            .request_empty(
                "/_hermitbox/files/mkdir",
                Method::POST,
                Some(json!({ "path": path })),
                None,
            )
            .await
    }

    /// Move or rename a persistent entry.
    pub async fn move_entry(&self, from: &str, to: &str) -> Result<()> {
        self.agent
            .request_empty(
                "/_hermitbox/files/move",
                Method::POST,
                Some(json!({ "from": from, "to": to })),
                None,
            )
            .await
    }

    /// Delete a file or directory from persistent storage.
    pub async fn delete(&self, path: &str) -> Result<()> {
        let url = format!(
            "/_hermitbox/files/content?{}",
            encode_query([("path", path)])
        );
        self.agent
            .request_empty(&url, Method::DELETE, None, None)
            .await
    }

    /// Find relative paths matching `pattern` within the agent search budget.
    pub async fn find(&self, pattern: &str) -> Result<Vec<String>> {
        #[derive(Deserialize)]
        struct Found {
            paths: Vec<String>,
        }
        let found: Found = self
            .agent
            .request_v2(
                "/_hermitbox/files/find",
                Method::POST,
                Some(json!({ "pattern": pattern })),
            )
            .await?;
        Ok(found.paths)
    }

    /// Search files under `paths` for `pattern`.
    pub async fn grep(&self, pattern: &str, paths: &[&str]) -> Result<Vec<GrepMatch>> {
        #[derive(Deserialize)]
        struct Grepped {
            matches: Vec<GrepMatch>,
        }
        let grepped: Grepped = self
            .agent
            .request_v2(
                "/_hermitbox/files/grep",
                Method::POST,
                Some(json!({ "pattern": pattern, "paths": paths })),
            )
            .await?;
        Ok(grepped.matches)
    }

    /// Replace regex matches of `pattern` with literal `text` across `paths`.
    pub async fn replace(&self, pattern: &str, text: &str, paths: &[&str]) -> Result<u64> {
        #[derive(Deserialize)]
        struct Replaced {
            replacements: u64,
        }
        let replaced: Replaced = self
            .agent
            .request_v2(
                "/_hermitbox/files/replace",
                Method::POST,
                Some(json!({ "pattern": pattern, "text": text, "paths": paths })),
            )
            .await?;
        Ok(replaced.replacements)
    }

    /// Set ordinary POSIX permission bits on `path`.
    pub async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        self.agent
            .request_v2_empty(
                "/_hermitbox/files/chmod",
                Method::POST,
                Some(json!({ "path": path, "mode": mode })),
            )
            .await
    }

    /// Grant a short-lived URL for one direct file GET or PUT.
    pub async fn url(&self, path: &str, method: FileUrlMethod) -> Result<FileUrlGrant> {
        let grant: FileUrlGrant = self
            .agent
            .request(
                "/_hermitbox/files/token",
                Method::POST,
                Some(json!({ "path": path, "method": method })),
                None,
            )
            .await?;
        let base = self.agent.token().await?.url;
        Ok(FileUrlGrant {
            url: format!("{}{}", base.trim_end_matches('/'), grant.url),
            expires_at: grant.expires_at,
        })
    }

    /// Watch `path` for changes over a bounded WebSocket stream.
    pub async fn watch(&self, path: &str) -> Result<BoxStream<Value>> {
        let ws_path = format!("/_hermitbox/files/watch?{}", encode_query([("path", path)]));
        let socket = self.agent.socket(&ws_path).await?;
        let (_, mut reader) = socket.split();
        let (tx, rx) = mpsc::channel::<Result<Value>>(128);
        tokio::spawn(async move {
            while let Some(frame) = reader.next().await {
                match frame {
                    Ok(Message::Text(text)) => match serde_json::from_str::<Value>(&text) {
                        Ok(value) => {
                            if tx.try_send(Ok(value)).is_err() {
                                let _ = tx
                                    .send(Err(HermitboxError::local(
                                        "file_watch_overflow",
                                        "File watch overflow",
                                    )))
                                    .await;
                                return;
                            }
                        }
                        Err(_) => {
                            let _ = tx
                                .send(Err(HermitboxError::local(
                                    "agent_protocol",
                                    "Invalid file watch frame",
                                )))
                                .await;
                            return;
                        }
                    },
                    Ok(Message::Close(_)) => return,
                    Ok(_) => {}
                    Err(error) => {
                        let _ = tx
                            .send(Err(HermitboxError::local(
                                "agent_socket",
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

    /// Upload one regular local file to `remote`, refusing symlinks.
    pub async fn upload(
        &self,
        local_path: impl AsRef<Path>,
        remote: &str,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        local_files::upload(self, local_path.as_ref(), remote, on_progress).await
    }

    /// Download `remote` to a local regular file, refusing symlinks.
    pub async fn download(
        &self,
        remote: &str,
        local_path: impl AsRef<Path>,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        local_files::download(self, remote, local_path.as_ref(), on_progress).await
    }

    /// Stream a local directory to `remote` as a bounded tar archive, refusing links.
    pub async fn upload_dir(
        &self,
        local_dir: impl AsRef<Path>,
        remote: &str,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        self.agent.require_version().await?;
        let url = format!(
            "/_hermitbox/files/archive?{}",
            encode_query([("path", remote)])
        );
        let agent = self.agent.clone();
        local_files::upload_dir(
            local_dir.as_ref(),
            move |stream| async move {
                let _ = agent
                    .raw(
                        &url,
                        Method::PUT,
                        Some(Body::wrap_stream(stream)),
                        Vec::new(),
                        None,
                    )
                    .await?;
                Ok(())
            },
            on_progress,
        )
        .await
    }

    /// Download `remote` directory to `local_dir`, refusing symlinks and path traversal.
    pub async fn download_dir(
        &self,
        remote: &str,
        local_dir: impl AsRef<Path>,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        if !self.is_running().await {
            return local_files::download_tree(self, remote, local_dir.as_ref(), on_progress).await;
        }
        self.agent.require_version().await?;
        let url = format!(
            "/_hermitbox/files/archive?{}",
            encode_query([("path", remote)])
        );
        let response = self
            .agent
            .raw(&url, Method::GET, None, Vec::new(), None)
            .await?;
        let stream: ByteStream = Box::pin(response.bytes_stream().map(|item| {
            item.map_err(|error| HermitboxError::local("file_interrupted", error.to_string()))
        }));
        local_files::download_dir(stream, local_dir.as_ref(), on_progress).await
    }

    /// Upsert changed regular files from `local_dir` into `remote_dir` by SHA-256 without deleting.
    pub async fn sync(&self, local_dir: impl AsRef<Path>, remote_dir: &str) -> Result<SyncResult> {
        local_files::sync(self, local_dir.as_ref(), remote_dir).await
    }
}
