// SPDX-License-Identifier: Apache-2.0
//! Native tool handles for headless browsers, X11 desktops, SSH leases and bucket mounts.
//! Private SSH keys are omitted from `Debug` and `Serialize` views.

use http::Method;
use http::header::{CONTENT_TYPE, HeaderValue};
use reqwest::Body;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::agent::{Agent, AgentSocket, WsConnection};
use crate::error::{HermitboxError, Result};
use crate::generated::agent::{BrowserEngine, MountView, SshCreated, ToolAccess};
use crate::generated::defaults::TOOLS_VERSION;
use crate::generated::operations::{SshAddress, SshTransport};
use crate::transport::{Transport, encode_segment};

/// Native X11 desktop handle for a sandbox.
#[derive(Debug, Clone)]
pub struct Desktop {
    agent: Agent,
}

impl Desktop {
    pub(crate) fn new(agent: Agent) -> Self {
        Self { agent }
    }

    async fn request<T: DeserializeOwned>(&self, path: &str, body: Option<Value>) -> Result<T> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        self.agent
            .request(&format!("/_hermitbox/{path}"), Method::POST, body, None)
            .await
    }

    async fn request_empty(&self, path: &str, body: Option<Value>) -> Result<()> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        self.agent
            .request_empty(&format!("/_hermitbox/{path}"), Method::POST, body, None)
            .await
    }

    /// Open the desktop service and return its expiring noVNC URL.
    pub async fn open(&self) -> Result<ToolAccess> {
        self.request("desktop", None).await
    }

    /// Capture a PNG screenshot of the X11 desktop.
    pub async fn screenshot(&self) -> Result<Vec<u8>> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        let response = self
            .agent
            .raw(
                "/_hermitbox/desktop/screenshot",
                Method::POST,
                None,
                Vec::new(),
                None,
            )
            .await?;
        response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|error| HermitboxError::local("stream_error", error.to_string()))
    }

    /// Click at desktop coordinates `(x, y)`.
    pub async fn click(&self, x: i64, y: i64) -> Result<()> {
        self.request_empty("desktop/click", Some(json!({ "x": x, "y": y })))
            .await
    }

    /// Move the desktop pointer to `(x, y)`.
    pub async fn move_to(&self, x: i64, y: i64) -> Result<()> {
        self.request_empty("desktop/move", Some(json!({ "x": x, "y": y })))
            .await
    }

    /// Type UTF-8 text into the active desktop window.
    pub async fn type_text(&self, text: &str) -> Result<()> {
        self.request_empty("desktop/type", Some(json!({ "text": text })))
            .await
    }

    /// Send a key combination (for example `"Return"` or `"ctrl+c"`).
    pub async fn key(&self, combo: &str) -> Result<()> {
        self.request_empty("desktop/key", Some(json!({ "combo": combo })))
            .await
    }

    /// Scroll the desktop pointer by `(dx, dy)`.
    pub async fn scroll(&self, dx: i64, dy: i64) -> Result<()> {
        self.request_empty("desktop/scroll", Some(json!({ "dx": dx, "dy": dy })))
            .await
    }
}

/// Native headless browser handle for a sandbox.
#[derive(Debug, Clone)]
pub struct Browser {
    agent: Agent,
}

impl Browser {
    pub(crate) fn new(agent: Agent) -> Self {
        Self { agent }
    }

    /// Open the headless browser and return its expiring CDP URL.
    pub async fn open(&self) -> Result<ToolAccess> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        self.agent
            .request("/_hermitbox/browser", Method::POST, None, None)
            .await
    }

    /// Open the headless browser on `engine` and return its expiring CDP URL. Lightpanda
    /// serves CDP without rendering pixels; Kitesurf renders on workerd and has no screencast.
    pub async fn open_engine(&self, engine: BrowserEngine) -> Result<ToolAccess> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        self.require_engine(engine).await?;
        self.agent
            .request(
                "/_hermitbox/browser",
                Method::POST,
                Some(json!({ "engine": engine.as_str() })),
                None,
            )
            .await
    }

    async fn require_engine(&self, engine: BrowserEngine) -> Result<()> {
        if engine == BrowserEngine::Chromium {
            return Ok(());
        }
        self.agent.require_browser_engine(engine.as_str()).await
    }

    /// Navigate to `url` and return a PNG screenshot.
    pub async fn screenshot(&self, url: &str) -> Result<Vec<u8>> {
        self.shoot(json!({ "url": url })).await
    }

    /// Navigate to `url` on `engine` and return a PNG screenshot. Lightpanda renders no
    /// pixels, so the agent refuses it.
    pub async fn screenshot_engine(&self, url: &str, engine: BrowserEngine) -> Result<Vec<u8>> {
        self.require_engine(engine).await?;
        self.shoot(json!({ "url": url, "engine": engine.as_str() }))
            .await
    }

    async fn shoot(&self, body: serde_json::Value) -> Result<Vec<u8>> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        let payload = serde_json::to_vec(&body)
            .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
        let response = self
            .agent
            .raw(
                "/_hermitbox/browser/screenshot",
                Method::POST,
                Some(Body::from(payload)),
                vec![(CONTENT_TYPE, HeaderValue::from_static("application/json"))],
                None,
            )
            .await?;
        response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|error| HermitboxError::local("stream_error", error.to_string()))
    }
}

/// Active SSH lease returned by `Ssh::open`. Serializes only the public `SshAddress` and never
/// prints the private key in `Debug`.
#[derive(Clone)]
pub struct SshAccess {
    address: SshAddress,
    key: String,
    agent: Agent,
}

impl std::fmt::Debug for SshAccess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SshAccess")
            .field("address", &self.address)
            .field("key", &"[redacted]")
            .finish()
    }
}

impl Serialize for SshAccess {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        self.address.serialize(serializer)
    }
}

impl SshAccess {
    pub fn address(&self) -> &SshAddress {
        &self.address
    }

    pub fn id(&self) -> &str {
        &self.address.id
    }

    pub fn host(&self) -> &str {
        &self.address.host
    }

    pub fn port(&self) -> i64 {
        self.address.port
    }

    pub fn user(&self) -> &str {
        &self.address.user
    }

    pub fn host_key(&self) -> &str {
        &self.address.host_key
    }

    pub fn expires_at(&self) -> i64 {
        self.address.expires_at
    }

    pub fn transport(&self) -> SshTransport {
        self.address.transport
    }

    pub fn web_socket_url(&self) -> Option<&str> {
        self.address.web_socket_url.as_deref()
    }

    /// Private OpenSSH key material generated for this lease.
    pub fn key(&self) -> &str {
        &self.key
    }

    /// Connect to the SSH WebSocket bridge when the lease advertises WebSocket transport.
    pub async fn connect(&self) -> Result<AgentSocket> {
        if self.address.web_socket_url.is_none() {
            return Err(HermitboxError::local(
                "unsupported",
                "This SSH lease does not advertise WebSocket transport",
            ));
        }
        self.agent
            .socket(&format!(
                "/_hermitbox/ssh/{}/connect",
                encode_segment(&self.address.id)
            ))
            .await
    }
}

/// Native SSH lease handle for a sandbox.
#[derive(Clone)]
pub struct Ssh {
    agent: Agent,
    api: Transport,
    sandbox_id: String,
}

impl std::fmt::Debug for Ssh {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ssh")
            .field("sandbox_id", &self.sandbox_id)
            .finish()
    }
}

impl Ssh {
    pub(crate) fn new(agent: Agent, api: Transport, sandbox_id: String) -> Self {
        Self {
            agent,
            api,
            sandbox_id,
        }
    }

    fn public_path(&self) -> String {
        format!("/v1/sandboxes/{}/ssh", encode_segment(&self.sandbox_id))
    }

    /// Create an SSH lease on the agent and register it with control. Cleans up the agent lease
    /// if control registration fails.
    pub async fn open(&self) -> Result<SshAccess> {
        self.agent.require_tools(TOOLS_VERSION).await?;
        let created: SshCreated = self
            .agent
            .request("/_hermitbox/ssh", Method::POST, None, None)
            .await?;
        let address = match self
            .api
            .request::<SshAddress>(
                &self.public_path(),
                Method::POST,
                Some(json!({ "id": created.id })),
                None,
            )
            .await
        {
            Ok(address) => address,
            Err(error) => {
                let _ = self
                    .agent
                    .request_empty(
                        &format!("/_hermitbox/ssh/{}", encode_segment(&created.id)),
                        Method::DELETE,
                        None,
                        None,
                    )
                    .await;
                return Err(error);
            }
        };
        Ok(SshAccess {
            address,
            key: created.key,
            agent: self.agent.clone(),
        })
    }

    /// Revoke the sandbox's SSH lease.
    pub async fn revoke(&self) -> Result<bool> {
        #[derive(Deserialize)]
        struct Revoked {
            revoked: bool,
        }
        let response: Revoked = self
            .api
            .request(&self.public_path(), Method::DELETE, None, None)
            .await?;
        Ok(response.revoked)
    }

    /// Connect directly to an existing SSH lease over WebSocket.
    pub async fn connect(&self, lease_id: &str) -> Result<AgentSocket> {
        self.agent
            .socket(&format!(
                "/_hermitbox/ssh/{}/connect",
                encode_segment(lease_id)
            ))
            .await
    }

    /// Return the WebSocket URL and subprotocols for an existing SSH lease.
    pub async fn connection(&self, lease_id: &str) -> Result<WsConnection> {
        self.agent
            .connection(&format!(
                "/_hermitbox/ssh/{}/connect",
                encode_segment(lease_id)
            ))
            .await
    }
}

/// List configured bucket mounts inside the sandbox.
pub(crate) async fn list_mounts(agent: &Agent) -> Result<Vec<MountView>> {
    #[derive(Deserialize)]
    struct Mounts {
        mounts: Vec<MountView>,
    }
    agent.require_tools(TOOLS_VERSION).await?;
    let response: Mounts = agent
        .request("/_hermitbox/mounts", Method::GET, None, None)
        .await?;
    Ok(response.mounts)
}
