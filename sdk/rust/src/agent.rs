// SPDX-License-Identifier: Apache-2.0
//! Direct sandbox agent transport, capability token caching, process handles and PTY terminals.
//! Caches only a scoped capability token, never a project key, and sends every mutation once.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::{SinkExt, StreamExt};
use http::header::{AUTHORIZATION, CONTENT_TYPE, HeaderName, HeaderValue};
use http::{Method, StatusCode};
use reqwest::{Body, Response};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, RwLock, mpsc};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use uuid::Uuid;

use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::generated::api::SandboxToken;
use crate::generated::defaults::{
    AGENT_VERSION, CAPTURE_BYTES, RUN_TIMEOUT_SECONDS, STDIN_BYTES, TOKEN_RENEW_BEFORE_SECONDS,
};
use crate::generated::operations::{AgentEvent, AgentExposed, AgentProcess, AgentResult, Command};
use crate::run::{Chunk, StreamName};
use crate::trace::traced_request;
use crate::transport::{
    BoxStream, ReceiverStream, Transport, check_response, encode_segment, install_crypto_provider,
    ndjson_stream,
};

/// WebSocket stream connected directly to the sandbox agent.
pub type AgentSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Pre-resolved WebSocket URL and subprotocols for connecting to an agent endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsConnection {
    pub url: String,
    pub protocols: Vec<String>,
}

/// Optional stdin configuration for starting a process.
#[derive(Debug, Clone)]
pub enum StdinInput {
    /// Open stdin pipe without writing any initial bytes.
    Open,
    /// Close stdin immediately (`stdin: false`).
    Closed,
    /// Open stdin, write these bytes in bounded chunks, then close stdin.
    Bytes(Vec<u8>),
}

impl From<bool> for StdinInput {
    fn from(value: bool) -> Self {
        if value { Self::Open } else { Self::Closed }
    }
}

impl From<&str> for StdinInput {
    fn from(value: &str) -> Self {
        Self::Bytes(value.as_bytes().to_vec())
    }
}

impl From<String> for StdinInput {
    fn from(value: String) -> Self {
        Self::Bytes(value.into_bytes())
    }
}

impl From<Vec<u8>> for StdinInput {
    fn from(value: Vec<u8>) -> Self {
        Self::Bytes(value)
    }
}

impl From<&[u8]> for StdinInput {
    fn from(value: &[u8]) -> Self {
        Self::Bytes(value.to_vec())
    }
}

/// Options for `Sandbox::spawn_with`.
#[derive(Debug, Clone, Default)]
pub struct StartOptions {
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    pub pty: bool,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub stdin: Option<StdinInput>,
    pub timeout: Option<DurationSpec>,
    pub idempotency_key: Option<String>,
}

impl StartOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cwd(mut self, value: impl Into<String>) -> Self {
        self.cwd = Some(value.into());
        self
    }

    pub fn env(mut self, values: BTreeMap<String, String>) -> Self {
        self.env = values;
        self
    }

    pub fn env_var(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn pty(mut self, enabled: bool) -> Self {
        self.pty = enabled;
        self
    }

    pub fn cols(mut self, cols: u16) -> Self {
        self.cols = Some(cols);
        self
    }

    pub fn rows(mut self, rows: u16) -> Self {
        self.rows = Some(rows);
        self
    }

    pub fn stdin(mut self, input: impl Into<StdinInput>) -> Self {
        self.stdin = Some(input.into());
        self
    }

    pub fn timeout(mut self, value: impl Into<DurationSpec>) -> Self {
        self.timeout = Some(value.into());
        self
    }

    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }
}

/// Options for opening a PTY terminal.
#[derive(Debug, Clone, Copy, Default)]
pub struct TerminalOptions {
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

impl TerminalOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cols(mut self, cols: u16) -> Self {
        self.cols = Some(cols);
        self
    }

    pub fn rows(mut self, rows: u16) -> Self {
        self.rows = Some(rows);
        self
    }
}

/// Probe mode for `Process::wait_for_port`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PortWaitMode {
    Http,
    Tcp,
}

/// Options for `Process::wait_for_port`.
#[derive(Debug, Clone, Default)]
pub struct PortWaitOptions {
    pub mode: Option<PortWaitMode>,
    pub path: Option<String>,
    pub status: Option<u16>,
    pub timeout: Option<DurationSpec>,
}

impl PortWaitOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mode(mut self, mode: PortWaitMode) -> Self {
        self.mode = Some(mode);
        self
    }

    pub fn path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    pub fn status(mut self, status: StatusCode) -> Self {
        self.status = Some(status.as_u16());
        self
    }

    pub fn timeout(mut self, value: impl Into<DurationSpec>) -> Self {
        self.timeout = Some(value.into());
        self
    }
}

#[derive(Default)]
struct AgentState {
    credential: Option<SandboxToken>,
    generation: u64,
    v2_checked: bool,
    kernels_checked: Option<u64>,
    tools_checked: Option<u64>,
}

#[derive(Clone)]
pub(crate) struct Agent {
    api: Transport,
    id: String,
    state: Arc<RwLock<AgentState>>,
    renew_lock: Arc<Mutex<()>>,
}

impl std::fmt::Debug for Agent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Agent").field("id", &self.id).finish()
    }
}

#[derive(Deserialize)]
struct HealthResponse {
    #[serde(rename = "apiVersion")]
    api_version: Option<u64>,
    #[serde(rename = "kernelsVersion")]
    kernels_version: Option<u64>,
    #[serde(rename = "toolsVersion")]
    tools_version: Option<u64>,
}

impl Agent {
    pub(crate) fn new(api: Transport, id: String) -> Self {
        Self {
            api,
            id,
            state: Arc::new(RwLock::new(AgentState::default())),
            renew_lock: Arc::new(Mutex::new(())),
        }
    }

    pub(crate) async fn invalidate(&self) {
        let mut guard = self.state.write().await;
        guard.generation = guard.generation.wrapping_add(1);
        guard.credential = None;
        guard.v2_checked = false;
        guard.kernels_checked = None;
        guard.tools_checked = None;
    }

    pub(crate) async fn token(&self) -> Result<SandboxToken> {
        {
            let guard = self.state.read().await;
            if let Some(token) = &guard.credential
                && is_token_fresh(token)
            {
                return Ok(token.clone());
            }
        }
        let _lock = self.renew_lock.lock().await;
        let generation = {
            let guard = self.state.read().await;
            if let Some(token) = &guard.credential
                && is_token_fresh(token)
            {
                return Ok(token.clone());
            }
            guard.generation
        };
        let path = format!("/v1/sandboxes/{}/token", encode_segment(&self.id));
        let token: SandboxToken = self.api.request(&path, Method::POST, None, None).await?;
        let mut guard = self.state.write().await;
        if guard.generation == generation {
            guard.credential = Some(token.clone());
        }
        Ok(token)
    }

    pub(crate) async fn raw(
        &self,
        path: &str,
        method: Method,
        body: Option<Body>,
        extra_headers: Vec<(HeaderName, HeaderValue)>,
        timeout: Option<Duration>,
    ) -> Result<Response> {
        let token = self.token().await?;
        let url = format!("{}{}", token.url.trim_end_matches('/'), path);
        let auth = HeaderValue::from_str(&format!("Bearer {}", token.token))
            .map_err(|error| HermitboxError::local("invalid_header", error.to_string()))?;
        let client = self.api.client().clone();
        let method_name = method.as_str().to_owned();
        traced_request(&method_name, move |trace_headers, trace_id| async move {
            let mut request = client.request(method, &url).header(AUTHORIZATION, auth);
            if let Some(duration) = timeout {
                request = request.timeout(duration);
            }
            for (name, value) in extra_headers {
                request = request.header(name, value);
            }
            for (name, value) in trace_headers {
                request = request.header(name, value);
            }
            if let Some(body) = body {
                request = request.body(body);
            }
            let response = request.send().await.map_err(|error| {
                HermitboxError::new(
                    None,
                    "transport_error",
                    error.to_string(),
                    None,
                    Some(trace_id.clone()),
                )
            })?;
            check_response(response, "agent_error", trace_id).await
        })
        .await
    }

    pub(crate) async fn request<T: DeserializeOwned>(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
        idempotency_key: Option<&str>,
    ) -> Result<T> {
        let response = self.send_json(path, method, body, idempotency_key).await?;
        response
            .json::<T>()
            .await
            .map_err(|error| HermitboxError::local("decode_error", error.to_string()))
    }

    pub(crate) async fn request_empty(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
        idempotency_key: Option<&str>,
    ) -> Result<()> {
        let response = self.send_json(path, method, body, idempotency_key).await?;
        if response.status() != StatusCode::NO_CONTENT {
            let _ = response.bytes().await;
        }
        Ok(())
    }

    async fn send_json(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
        idempotency_key: Option<&str>,
    ) -> Result<Response> {
        let mut headers = Vec::new();
        let req_body = match body {
            Some(value) => {
                headers.push((CONTENT_TYPE, HeaderValue::from_static("application/json")));
                let bytes = serde_json::to_vec(&value)
                    .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
                Some(Body::from(bytes))
            }
            None => None,
        };
        if let Some(key) = idempotency_key {
            let value = HeaderValue::from_str(key)
                .map_err(|error| HermitboxError::local("invalid_header", error.to_string()))?;
            headers.push((HeaderName::from_static("idempotency-key"), value));
        }
        self.raw(path, method, req_body, headers, None).await
    }

    pub(crate) async fn require_version(&self) -> Result<()> {
        if self.state.read().await.v2_checked {
            return Ok(());
        }
        let health: HealthResponse = self
            .request("/_hermitbox/health", Method::GET, None, None)
            .await?;
        if health.api_version.unwrap_or(1) < AGENT_VERSION {
            return Err(HermitboxError::local(
                "unsupported",
                format!("This operation requires agent API version {AGENT_VERSION}"),
            ));
        }
        self.state.write().await.v2_checked = true;
        Ok(())
    }

    pub(crate) async fn require_kernels(&self, version: u64) -> Result<()> {
        if self.state.read().await.kernels_checked == Some(version) {
            return Ok(());
        }
        let health: HealthResponse = self
            .request("/_hermitbox/health", Method::GET, None, None)
            .await?;
        if health.kernels_version.unwrap_or(0) < version {
            return Err(HermitboxError::local(
                "unsupported",
                "This agent does not provide language kernels",
            ));
        }
        self.state.write().await.kernels_checked = Some(version);
        Ok(())
    }

    pub(crate) async fn require_tools(&self, version: u64) -> Result<()> {
        if self.state.read().await.tools_checked == Some(version) {
            return Ok(());
        }
        let health: HealthResponse = self
            .request("/_hermitbox/health", Method::GET, None, None)
            .await?;
        if health.tools_version.unwrap_or(0) < version {
            return Err(HermitboxError::local(
                "unsupported",
                "This agent does not provide native tools",
            ));
        }
        self.state.write().await.tools_checked = Some(version);
        Ok(())
    }

    pub(crate) async fn request_v2<T: DeserializeOwned>(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
    ) -> Result<T> {
        self.require_version().await?;
        self.request(path, method, body, None).await
    }

    pub(crate) async fn request_v2_empty(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
    ) -> Result<()> {
        self.require_version().await?;
        self.request_empty(path, method, body, None).await
    }

    pub(crate) async fn start(&self, command: Command, options: StartOptions) -> Result<Process> {
        let timeout = match options.timeout {
            Some(duration) => Some(duration.to_whole_seconds()?),
            None => None,
        };
        let mut body = serde_json::Map::new();
        body.insert(
            "command".to_owned(),
            serde_json::to_value(command)
                .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?,
        );
        if let Some(cwd) = options.cwd {
            body.insert("cwd".to_owned(), Value::String(cwd));
        }
        if !options.env.is_empty() {
            body.insert(
                "env".to_owned(),
                serde_json::to_value(&options.env)
                    .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?,
            );
        }
        if options.pty {
            body.insert("pty".to_owned(), Value::Bool(true));
        }
        if let Some(cols) = options.cols {
            body.insert("cols".to_owned(), Value::from(cols));
        }
        if let Some(rows) = options.rows {
            body.insert("rows".to_owned(), Value::from(rows));
        }
        let stdin_bytes = match options.stdin {
            None => None,
            Some(StdinInput::Closed) => {
                body.insert("stdin".to_owned(), Value::Bool(false));
                None
            }
            Some(StdinInput::Open) => {
                body.insert("stdin".to_owned(), Value::Bool(true));
                None
            }
            Some(StdinInput::Bytes(bytes)) => {
                body.insert("stdin".to_owned(), Value::Bool(true));
                Some(bytes)
            }
        };
        if let Some(secs) = timeout {
            body.insert("timeout".to_owned(), Value::from(secs));
        }
        let key = options
            .idempotency_key
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let process: AgentProcess = self
            .request(
                "/_hermitbox/processes",
                Method::POST,
                Some(Value::Object(body)),
                Some(&key),
            )
            .await?;
        let handle = Process::new(self.clone(), process);
        if let Some(bytes) = stdin_bytes {
            let stdin = handle.stdin();
            let delivery = async {
                for chunk in bytes.chunks(STDIN_BYTES) {
                    stdin.write(chunk).await?;
                }
                stdin.close().await
            }
            .await;
            if let Err(error) = delivery {
                return Err(HermitboxError::local_with_details(
                    "stdin_failed",
                    "Input delivery failed; inspect the process before deciding whether to stop it",
                    json!({ "processId": handle.id(), "cause": error.message }),
                ));
            }
        }
        Ok(handle)
    }

    pub(crate) async fn processes(&self) -> Result<Vec<Process>> {
        #[derive(Deserialize)]
        struct Response {
            processes: Vec<AgentProcess>,
        }
        let listed: Response = self
            .request("/_hermitbox/processes", Method::GET, None, None)
            .await?;
        Ok(listed
            .processes
            .into_iter()
            .map(|view| Process::new(self.clone(), view))
            .collect())
    }

    pub(crate) async fn expose(&self, port: u16) -> Result<AgentExposed> {
        self.request(
            "/_hermitbox/ports",
            Method::POST,
            Some(json!({ "port": port })),
            None,
        )
        .await
    }

    pub(crate) async fn unexpose(&self, port: u16) -> Result<()> {
        self.request_empty(
            &format!("/_hermitbox/ports/{port}"),
            Method::DELETE,
            None,
            None,
        )
        .await
    }

    pub(crate) async fn connection(&self, path: &str) -> Result<WsConnection> {
        let token = self.token().await?;
        let base = token.url.trim_end_matches('/');
        let ws_base = if let Some(rest) = base.strip_prefix("http:") {
            format!("ws:{rest}")
        } else if let Some(rest) = base.strip_prefix("https:") {
            format!("wss:{rest}")
        } else {
            base.to_owned()
        };
        Ok(WsConnection {
            url: format!("{ws_base}{path}"),
            protocols: vec![
                "hermitbox".to_owned(),
                format!("hermitbox-token.{}", token.token),
            ],
        })
    }

    pub(crate) async fn socket(&self, path: &str) -> Result<AgentSocket> {
        install_crypto_provider();
        let connection = self.connection(path).await?;
        let mut request = connection
            .url
            .as_str()
            .into_client_request()
            .map_err(|error| HermitboxError::local("agent_socket", error.to_string()))?;
        let subprotocol = HeaderValue::from_str(&connection.protocols.join(", "))
            .map_err(|error| HermitboxError::local("agent_socket", error.to_string()))?;
        request
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", subprotocol);
        let (socket, _) = connect_async(request)
            .await
            .map_err(|error| HermitboxError::local("agent_socket", error.to_string()))?;
        Ok(socket)
    }

    pub(crate) async fn open_terminal(
        &self,
        path: &str,
        options: TerminalOptions,
    ) -> Result<Terminal> {
        let socket = self.socket(path).await?;
        let terminal = Terminal::from_socket(socket);
        if options.cols.is_some() || options.rows.is_some() {
            terminal
                .resize(options.cols.unwrap_or(80), options.rows.unwrap_or(24))
                .await?;
        }
        Ok(terminal)
    }
}

fn is_token_fresh(token: &SandboxToken) -> bool {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs()) as i64;
    token.expires_at > now + TOKEN_RENEW_BEFORE_SECONDS as i64
}

/// Decoded output or exit event from an agent process or terminal stream.
#[derive(Debug, Clone)]
pub(crate) enum OutputEvent {
    Chunk {
        stream: StreamName,
        data: String,
        truncated: bool,
    },
    Exit(AgentResult),
}

/// Decode base64 `AgentEvent` frames into incremental UTF-8 chunks and the terminal exit result.
pub(crate) fn decode_output(mut events: BoxStream<AgentEvent>) -> BoxStream<OutputEvent> {
    let (tx, rx) = mpsc::channel::<Result<OutputEvent>>(64);
    tokio::spawn(async move {
        let mut stdout_buf = Utf8StreamDecoder::default();
        let mut stderr_buf = Utf8StreamDecoder::default();
        while let Some(item) = events.next().await {
            let event = match item {
                Ok(event) => event,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            match event {
                AgentEvent::Output { bytes, stream } => {
                    let stream_name = match stream.as_str() {
                        "stdout" => StreamName::Stdout,
                        "stderr" => StreamName::Stderr,
                        _ => {
                            let _ = tx
                                .send(Err(HermitboxError::local(
                                    "agent_protocol",
                                    "Unknown output stream",
                                )))
                                .await;
                            return;
                        }
                    };
                    let decoded = match BASE64.decode(&bytes) {
                        Ok(raw) => raw,
                        Err(error) => {
                            let _ = tx
                                .send(Err(HermitboxError::local(
                                    "agent_protocol",
                                    format!("Invalid output base64: {error}"),
                                )))
                                .await;
                            return;
                        }
                    };
                    let decoder = match stream_name {
                        StreamName::Stdout => &mut stdout_buf,
                        StreamName::Stderr => &mut stderr_buf,
                    };
                    let text = decoder.push(&decoded);
                    if !text.is_empty()
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: stream_name,
                                data: text,
                                truncated: false,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                }
                AgentEvent::Truncated => {
                    if tx
                        .send(Ok(OutputEvent::Chunk {
                            stream: StreamName::Stdout,
                            data: String::new(),
                            truncated: true,
                        }))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                AgentEvent::Exit { result } => {
                    let stdout_tail = stdout_buf.finish();
                    if !stdout_tail.is_empty()
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stdout,
                                data: stdout_tail,
                                truncated: false,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    let stderr_tail = stderr_buf.finish();
                    if !stderr_tail.is_empty()
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stderr,
                                data: stderr_tail,
                                truncated: false,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    if result.stdout_truncated
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stdout,
                                data: String::new(),
                                truncated: true,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    if result.stderr_truncated
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stderr,
                                data: String::new(),
                                truncated: true,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    let _ = tx.send(Ok(OutputEvent::Exit(result))).await;
                    // Close at the protocol's exit event without waiting for an intermediary EOF.
                    return;
                }
            }
        }
    });
    Box::pin(ReceiverStream(rx))
}

#[derive(Default)]
pub(crate) struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid_up_to = error.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(prefix) = std::str::from_utf8(&self.pending[..valid_up_to]) {
                            out.push_str(prefix);
                        }
                        self.pending.drain(..valid_up_to);
                    }
                    if let Some(len) = error.error_len() {
                        out.push('\u{FFFD}');
                        self.pending.drain(..len);
                    } else {
                        break;
                    }
                }
            }
        }
        out
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let out = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        out
    }
}

/// Handle to a running or retained process inside a sandbox.
#[derive(Debug, Clone)]
pub struct Process {
    agent: Agent,
    view: AgentProcess,
}

/// Stdin writer for a `Process`.
#[derive(Debug, Clone)]
pub struct ProcessStdin {
    agent: Agent,
    path: String,
}

impl ProcessStdin {
    /// Write bytes or UTF-8 text to the process's stdin pipe.
    pub async fn write(&self, data: impl AsRef<[u8]>) -> Result<()> {
        let bytes = data.as_ref().to_vec();
        let _ = self
            .agent
            .raw(
                &self.path,
                Method::POST,
                Some(Body::from(bytes)),
                Vec::new(),
                None,
            )
            .await?;
        Ok(())
    }

    /// Close the process's stdin pipe.
    pub async fn close(&self) -> Result<()> {
        self.agent
            .request_empty(&self.path, Method::DELETE, None, None)
            .await
    }
}

impl Process {
    pub(crate) fn new(agent: Agent, view: AgentProcess) -> Self {
        Self { agent, view }
    }

    pub fn id(&self) -> &str {
        &self.view.id
    }

    pub fn pid(&self) -> u64 {
        self.view.pid
    }

    pub fn view(&self) -> &AgentProcess {
        &self.view
    }

    pub fn stdin(&self) -> ProcessStdin {
        ProcessStdin {
            agent: self.agent.clone(),
            path: self.path("/stdin"),
        }
    }

    fn path(&self, suffix: &str) -> String {
        format!(
            "/_hermitbox/processes/{}{suffix}",
            encode_segment(&self.view.id)
        )
    }

    /// Attach a PTY WebSocket terminal to this process.
    pub async fn terminal(&self, options: TerminalOptions) -> Result<Terminal> {
        self.agent.open_terminal(&self.path("/ws"), options).await
    }

    /// Wait until this process listens on `port` (TCP or HTTP readiness).
    pub async fn wait_for_port(&self, port: u16, options: PortWaitOptions) -> Result<bool> {
        #[derive(Deserialize)]
        struct Ready {
            ready: bool,
        }
        let timeout = match options.timeout {
            Some(duration) => duration.to_seconds()?,
            None => RUN_TIMEOUT_SECONDS as f64,
        };
        let mut body = json!({
            "kind": "port",
            "port": port,
            "timeout": timeout,
        });
        if let Some(map) = body.as_object_mut() {
            if let Some(mode) = options.mode {
                map.insert("mode".to_owned(), json!(mode));
            }
            if let Some(path) = options.path {
                map.insert("path".to_owned(), Value::String(path));
            }
            if let Some(status) = options.status {
                map.insert("status".to_owned(), Value::from(status));
            }
        }
        let response: Ready = self
            .agent
            .request_v2(&self.path("/ready"), Method::POST, Some(body))
            .await?;
        Ok(response.ready)
    }

    /// Wait until output matches the regular expression `pattern`.
    pub async fn wait_for_log(&self, pattern: &str, timeout: Option<DurationSpec>) -> Result<bool> {
        #[derive(Deserialize)]
        struct Matched {
            matched: bool,
        }
        let secs = match timeout {
            Some(duration) => duration.to_seconds()?,
            None => RUN_TIMEOUT_SECONDS as f64,
        };
        let response: Matched = self
            .agent
            .request_v2(
                &self.path("/ready"),
                Method::POST,
                Some(json!({ "kind": "log", "pattern": pattern, "timeout": secs })),
            )
            .await?;
        Ok(response.matched)
    }

    /// Wait for the process to exit within `timeout`.
    pub async fn wait_for_exit(&self, timeout: Option<DurationSpec>) -> Result<AgentResult> {
        let secs = match timeout {
            Some(duration) => duration.to_seconds()?,
            None => RUN_TIMEOUT_SECONDS as f64,
        };
        self.agent
            .request_v2(
                &self.path("/ready"),
                Method::POST,
                Some(json!({ "kind": "exit", "timeout": secs })),
            )
            .await
    }

    /// Wait for the process's terminal status.
    pub async fn wait(&self) -> Result<AgentResult> {
        self.agent
            .request(&self.path("/wait"), Method::GET, None, None)
            .await
    }

    /// Deliver a POSIX signal name (e.g. `"TERM"`, `"KILL"`, `"INT"`).
    pub async fn signal(&self, signal: &str) -> Result<()> {
        self.agent
            .request_empty(
                &self.path("/signal"),
                Method::POST,
                Some(json!({ "signal": signal })),
                None,
            )
            .await
    }

    /// Send `SIGKILL` to the process.
    pub async fn kill(&self) -> Result<()> {
        self.signal("KILL").await
    }

    /// Resize the process's PTY.
    pub async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        self.agent
            .request_empty(
                &self.path("/resize"),
                Method::POST,
                Some(json!({ "cols": cols, "rows": rows })),
                None,
            )
            .await
    }

    /// Stream raw agent output and exit frames.
    pub async fn events(&self) -> Result<BoxStream<AgentEvent>> {
        let response = self
            .agent
            .raw(&self.path("/output"), Method::GET, None, Vec::new(), None)
            .await?;
        Ok(ndjson_stream(response, None))
    }

    /// Stream decoded stdout and stderr chunks.
    pub async fn stream(&self) -> Result<BoxStream<Chunk>> {
        let events = self.events().await?;
        Ok(chunks_from_events(events))
    }

    /// Alias for `stream()`, matching TypeScript and Python `process.logs()`.
    pub async fn logs(&self) -> Result<BoxStream<Chunk>> {
        self.stream().await
    }

    /// Stream complete lines from stdout and stderr with bounded line buffering.
    pub async fn lines(&self) -> Result<BoxStream<String>> {
        let chunks = self.stream().await?;
        Ok(crate::run::lines_stream(chunks))
    }
}

pub(crate) fn chunks_from_events(events: BoxStream<AgentEvent>) -> BoxStream<Chunk> {
    let mut decoded = decode_output(events);
    let (tx, rx) = mpsc::channel::<Result<Chunk>>(64);
    tokio::spawn(async move {
        while let Some(item) = decoded.next().await {
            match item {
                Ok(OutputEvent::Chunk { stream, data, .. }) if !data.is_empty() => {
                    if tx.send(Ok(Chunk { stream, data })).await.is_err() {
                        return;
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            }
        }
    });
    Box::pin(ReceiverStream(rx))
}

/// Interactive PTY terminal handle over an agent WebSocket.
pub struct Terminal {
    outbound: mpsc::Sender<Message>,
    inbound: Mutex<Option<mpsc::Receiver<Result<AgentEvent>>>>,
}

impl std::fmt::Debug for Terminal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Terminal").finish()
    }
}

/// Stdin writer for a `Terminal`.
#[derive(Clone)]
pub struct TerminalStdin {
    outbound: mpsc::Sender<Message>,
}

impl std::fmt::Debug for TerminalStdin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TerminalStdin").finish()
    }
}

impl TerminalStdin {
    /// Send UTF-8 text or raw bytes to the terminal.
    pub async fn write(&self, data: impl AsRef<[u8]>) -> Result<()> {
        let frame = json!({
            "type": "stdin",
            "bytes": BASE64.encode(data.as_ref()),
        })
        .to_string();
        self.outbound
            .send(Message::Text(frame.into()))
            .await
            .map_err(|_| HermitboxError::local("agent_socket", "Terminal is closed"))
    }
}

impl Terminal {
    fn from_socket(socket: AgentSocket) -> Self {
        let (mut writer, mut reader) = socket.split();
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(64);
        let (in_tx, in_rx) = mpsc::channel::<Result<AgentEvent>>(128);
        tokio::spawn(async move {
            while let Some(message) = out_rx.recv().await {
                let closing = matches!(message, Message::Close(_));
                if writer.send(message).await.is_err() || closing {
                    break;
                }
            }
            let _ = writer.close().await;
        });
        tokio::spawn(async move {
            while let Some(frame) = reader.next().await {
                match frame {
                    Ok(Message::Text(text)) => match serde_json::from_str::<AgentEvent>(&text) {
                        Ok(event) => {
                            if in_tx.try_send(Ok(event)).is_err() {
                                let _ = in_tx
                                    .send(Err(HermitboxError::local(
                                        "agent_backpressure",
                                        "Terminal consumer fell behind",
                                    )))
                                    .await;
                                return;
                            }
                        }
                        Err(_) => {
                            let _ = in_tx
                                .send(Err(HermitboxError::local(
                                    "agent_protocol",
                                    "Invalid terminal frame",
                                )))
                                .await;
                            return;
                        }
                    },
                    Ok(Message::Close(_)) => return,
                    Ok(_) => {}
                    Err(error) => {
                        let _ = in_tx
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
        Self {
            outbound: out_tx,
            inbound: Mutex::new(Some(in_rx)),
        }
    }

    pub fn stdin(&self) -> TerminalStdin {
        TerminalStdin {
            outbound: self.outbound.clone(),
        }
    }

    pub async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let frame = json!({ "type": "resize", "cols": cols, "rows": rows }).to_string();
        self.outbound
            .send(Message::Text(frame.into()))
            .await
            .map_err(|_| HermitboxError::local("agent_socket", "Terminal is closed"))
    }

    pub async fn signal(&self, signal: &str) -> Result<()> {
        let frame = json!({ "type": "signal", "signal": signal }).to_string();
        self.outbound
            .send(Message::Text(frame.into()))
            .await
            .map_err(|_| HermitboxError::local("agent_socket", "Terminal is closed"))
    }

    pub async fn close(&self) -> Result<()> {
        let _ = self.outbound.send(Message::Close(None)).await;
        Ok(())
    }

    /// Take the terminal's event stream (single consumer).
    pub async fn events(&self) -> Result<BoxStream<AgentEvent>> {
        let rx = self.inbound.lock().await.take().ok_or_else(|| {
            HermitboxError::local("stream_consumed", "Terminal stream has one consumer")
        })?;
        Ok(Box::pin(ReceiverStream(rx)))
    }

    /// Take the terminal's decoded stdout/stderr stream (single consumer).
    pub async fn stream(&self) -> Result<BoxStream<Chunk>> {
        let events = self.events().await?;
        Ok(chunks_from_events(events))
    }
}

/// Ensure bounded capture room for stdout/stderr accumulation.
pub(crate) fn push_bounded(target: &mut String, data: &str, truncated: &mut bool) {
    let remaining = CAPTURE_BYTES.saturating_sub(target.len());
    if data.len() <= remaining {
        target.push_str(data);
    } else {
        let mut cut = remaining;
        while cut > 0 && !data.is_char_boundary(cut) {
            cut -= 1;
        }
        target.push_str(&data[..cut]);
        *truncated = true;
    }
}
