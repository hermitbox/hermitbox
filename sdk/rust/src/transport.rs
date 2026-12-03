// SPDX-License-Identifier: Apache-2.0
//! Private authenticated HTTP transport and NDJSON stream decoder. Sends each request once with
//! redirects disabled so Bearer credentials never cross origins; endpoint logic lives elsewhere.

use std::pin::Pin;
use std::sync::OnceLock;
use std::time::Duration;

use bytes::Bytes;
use futures_core::Stream;
use futures_util::StreamExt;
use http::header::{AUTHORIZATION, CONTENT_TYPE, HeaderName, HeaderValue};
use http::{Method, StatusCode};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Body, Client, Response, redirect::Policy};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::error::{HermitboxError, Result};
use crate::trace::traced_request;

const PATH_SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

/// Boxed async stream returned by streaming SDK methods.
pub type BoxStream<T> = Pin<Box<dyn Stream<Item = Result<T>> + Send>>;

/// Boxed byte stream for streaming file downloads.
pub type ByteStream = BoxStream<Bytes>;

#[derive(Clone)]
pub(crate) struct Transport {
    base_url: String,
    key: String,
    client: Client,
}

impl std::fmt::Debug for Transport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Transport")
            .field("base_url", &self.base_url)
            .field("key", &"[redacted]")
            .finish()
    }
}

impl Transport {
    pub(crate) fn new(url: String, key: String, client: Client) -> Self {
        Self {
            base_url: url.trim_end_matches('/').to_owned(),
            key,
            client,
        }
    }

    pub(crate) fn client(&self) -> &Client {
        &self.client
    }

    pub(crate) async fn raw(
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
                let encoded = serde_json::to_vec(&value)
                    .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
                Some(Body::from(encoded))
            }
            None => None,
        };
        if let Some(key) = idempotency_key {
            let value = HeaderValue::from_str(key)
                .map_err(|error| HermitboxError::local("invalid_header", error.to_string()))?;
            headers.push((HeaderName::from_static("idempotency-key"), value));
        }
        self.send(path, method, req_body, headers).await
    }

    pub(crate) async fn transfer(
        &self,
        path: &str,
        method: Method,
        body: Option<Body>,
    ) -> Result<Response> {
        self.send(path, method, body, Vec::new()).await
    }

    pub(crate) async fn request<T: DeserializeOwned>(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
        idempotency_key: Option<&str>,
    ) -> Result<T> {
        let response = self.raw(path, method, body, idempotency_key).await?;
        response
            .json::<T>()
            .await
            .map_err(|error| HermitboxError::local("decode_error", error.to_string()))
    }

    pub(crate) async fn request_json<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        method: Method,
        body: &B,
        idempotency_key: Option<&str>,
    ) -> Result<T> {
        let value = serde_json::to_value(body)
            .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
        self.request(path, method, Some(value), idempotency_key)
            .await
    }

    async fn send(
        &self,
        path: &str,
        method: Method,
        body: Option<Body>,
        extra_headers: Vec<(HeaderName, HeaderValue)>,
    ) -> Result<Response> {
        let url = format!("{}{}", self.base_url, path);
        let auth = HeaderValue::from_str(&format!("Bearer {}", self.key))
            .map_err(|error| HermitboxError::local("invalid_header", error.to_string()))?;
        let client = self.client.clone();
        let method_name = method.as_str().to_owned();
        traced_request(&method_name, move |trace_headers, trace_id| async move {
            let mut request = client.request(method, &url).header(AUTHORIZATION, auth);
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
            check_response(response, "http_error", trace_id).await
        })
        .await
    }
}

/// Build the SDK's TLS 1.3-only AWS-LC crypto provider with hybrid
/// `X25519MLKEM768` preferred ahead of P-384 and legacy curves.
pub(crate) fn crypto_provider() -> rustls::crypto::CryptoProvider {
    use rustls::crypto::aws_lc_rs::kx_group;
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| suite.version() == &rustls::version::TLS13);
    provider.kx_groups = vec![
        kx_group::X25519MLKEM768,
        kx_group::SECP384R1,
        kx_group::X25519,
        kx_group::SECP256R1,
    ];
    provider
}

/// Ensure rustls uses the AWS-LC post-quantum TLS 1.3 provider once per process.
pub(crate) fn install_crypto_provider() {
    static INSTALLED: OnceLock<()> = OnceLock::new();
    INSTALLED.get_or_init(|| {
        let _ = crypto_provider().install_default();
    });
}

/// Build the default reqwest client with redirects disabled, TLS 1.3 only, and AWS-LC.
pub(crate) fn build_http_client(timeout: Option<Duration>) -> Result<Client> {
    install_crypto_provider();
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .min_tls_version(reqwest::tls::Version::TLS_1_3);
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    builder
        .build()
        .map_err(|error| HermitboxError::local("client_init", error.to_string()))
}

/// Validate an HTTP response and convert non-2xx responses into a `HermitboxError`.
pub(crate) async fn check_response(
    response: Response,
    fallback_code: &str,
    trace_id: String,
) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let reason = status.canonical_reason().unwrap_or("HTTP error").to_owned();
    let bytes = response.bytes().await.unwrap_or_default();
    let parsed = serde_json::from_slice::<Value>(&bytes).ok();
    let envelope = parsed.as_ref().and_then(|value| value.get("error"));
    let code = envelope
        .and_then(|err| err.get("code"))
        .and_then(Value::as_str)
        .unwrap_or(fallback_code)
        .to_owned();
    let message = envelope
        .and_then(|err| err.get("message"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or(reason);
    let details = envelope.and_then(|err| err.get("details")).cloned();
    Err(HermitboxError::new(
        Some(status),
        code,
        message,
        details,
        Some(trace_id),
    ))
}

/// Percent-encode one URL path segment safely.
pub(crate) fn encode_segment(value: &str) -> String {
    utf8_percent_encode(value, PATH_SEGMENT).to_string()
}

/// Build a `key=value` query string with proper form-urlencoded escaping.
pub(crate) fn encode_query<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in pairs {
        serializer.append_pair(key, value);
    }
    serializer.finish()
}

/// Decode an HTTP response body as an NDJSON stream of typed values, preserving split UTF-8 bytes
/// across network chunks and enforcing an optional per-line byte limit.
pub fn ndjson_stream<T: DeserializeOwned + Send + 'static>(
    response: Response,
    max_line: Option<usize>,
) -> BoxStream<T> {
    let byte_stream = response.bytes_stream().map(|chunk| {
        chunk.map_err(|error| HermitboxError::local("stream_error", error.to_string()))
    });
    ndjson_from_bytes(Box::pin(byte_stream), max_line)
}

/// Poll the next item from `stream`, returning `None` immediately once `tx` has no receiver.
pub(crate) async fn next_or_closed<S, T>(
    stream: &mut S,
    tx: &tokio::sync::mpsc::Sender<T>,
) -> Option<S::Item>
where
    S: futures_core::Stream + Unpin,
{
    let closed = std::pin::pin!(tx.closed());
    let next = std::pin::pin!(stream.next());
    match futures_util::future::select(closed, next).await {
        futures_util::future::Either::Left(_) => None,
        futures_util::future::Either::Right((item, _)) => item,
    }
}

/// Decode a byte stream into NDJSON items; exposed for streaming tests without HTTP framing.
pub fn ndjson_from_bytes<T: DeserializeOwned + Send + 'static>(
    mut stream: ByteStream,
    max_line: Option<usize>,
) -> BoxStream<T> {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<T>>(64);
    tokio::spawn(async move {
        let mut buffer = Vec::<u8>::new();
        while let Some(chunk) = next_or_closed(&mut stream, &tx).await {
            let bytes = match chunk {
                Ok(bytes) => bytes,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            buffer.extend_from_slice(&bytes);
            loop {
                if let Some(newline) = buffer.iter().position(|&b| b == b'\n') {
                    if let Some(limit) = max_line
                        && newline > limit
                    {
                        let _ = tx
                            .send(Err(HermitboxError::local(
                                "output_overflow",
                                "Agent event exceeded its line budget",
                            )))
                            .await;
                        return;
                    }
                    let line = buffer.drain(..=newline).collect::<Vec<u8>>();
                    let slice = &line[..line.len() - 1];
                    if !slice.iter().all(u8::is_ascii_whitespace) {
                        match serde_json::from_slice::<T>(slice) {
                            Ok(item) => {
                                if tx.send(Ok(item)).await.is_err() {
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
                } else {
                    if let Some(limit) = max_line
                        && buffer.len() > limit
                    {
                        let _ = tx
                            .send(Err(HermitboxError::local(
                                "output_overflow",
                                "Agent event exceeded its line budget",
                            )))
                            .await;
                        return;
                    }
                    break;
                }
            }
        }
        if !buffer.iter().all(u8::is_ascii_whitespace) {
            if let Some(limit) = max_line
                && buffer.len() > limit
            {
                let _ = tx
                    .send(Err(HermitboxError::local(
                        "output_overflow",
                        "Agent event exceeded its line budget",
                    )))
                    .await;
                return;
            }
            let item = serde_json::from_slice::<T>(&buffer)
                .map_err(|error| HermitboxError::local("decode_error", error.to_string()));
            let _ = tx.send(item).await;
        }
    });
    Box::pin(ReceiverStream(rx))
}

/// Convert an `mpsc::Receiver` into a `Stream`.
pub(crate) struct ReceiverStream<T>(pub(crate) tokio::sync::mpsc::Receiver<T>);

impl<T> Stream for ReceiverStream<T> {
    type Item = T;

    fn poll_next(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

/// Check whether an HTTP error status is a transient gateway/restart answer.
pub(crate) fn is_transient_gateway(status: Option<StatusCode>) -> bool {
    matches!(
        status,
        Some(
            StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT
        )
    )
}

#[cfg(test)]
mod tests {
    use super::crypto_provider;
    use rustls::NamedGroup;

    #[test]
    fn sdk_provider_is_tls13_only_and_prefers_x25519mlkem768() {
        let provider = crypto_provider();
        assert!(!provider.cipher_suites.is_empty());
        assert!(
            provider
                .cipher_suites
                .iter()
                .all(|suite| suite.version() == &rustls::version::TLS13)
        );
        assert_eq!(provider.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
        assert_eq!(provider.kx_groups[1].name(), NamedGroup::secp384r1);
    }
}
