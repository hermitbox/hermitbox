// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! Standard W3C request context for the node's authenticated HTTP listener.
use axum::http::{HeaderMap, Method, StatusCode};
use opentelemetry::propagation::TextMapPropagator;
use opentelemetry::trace::{
    FutureExt, SpanKind, Status, TraceContextExt, TraceId, Tracer, TracerProvider,
};
use opentelemetry::{Context, KeyValue};
use opentelemetry_http::{HeaderExtractor, HeaderInjector};
use opentelemetry_sdk::propagation::TraceContextPropagator;
use opentelemetry_sdk::trace::{SdkTracer, SdkTracerProvider};

#[derive(Clone)]
pub(super) struct NodeTracer(SdkTracer);

impl NodeTracer {
    pub(super) fn new() -> anyhow::Result<Self> {
        let mut provider = SdkTracerProvider::builder().with_resource(
            opentelemetry_sdk::Resource::builder()
                .with_service_name("hermitboxd")
                .build(),
        );
        let endpoint = [
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "OTEL_EXPORTER_OTLP_ENDPOINT",
        ]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .find(|value| !value.is_empty());
        if let Some(endpoint) = endpoint {
            let address = reqwest_otel::Url::parse(&endpoint)
                .map_err(|_| anyhow::anyhow!("Invalid OTLP trace endpoint"))?;
            anyhow::ensure!(
                matches!(address.scheme(), "http" | "https") && address.has_host(),
                "OTLP trace endpoint requires an HTTP or HTTPS URL"
            );
            let exporter = opentelemetry_otlp::SpanExporter::builder()
                .with_http()
                .build()?;
            provider = provider.with_batch_exporter(exporter);
        }
        Ok(Self(provider.build().tracer("hermitbox.node")))
    }

    pub(super) fn start(&self, headers: &HeaderMap, method: &Method, route: &str) -> RequestTrace {
        let parent = TraceContextPropagator::new()
            .extract_with_context(&Context::new(), &HeaderExtractor(headers));
        let span = self
            .0
            .span_builder("hermitbox node request")
            .with_kind(SpanKind::Server)
            .with_attributes([
                KeyValue::new("http.request.method", method.as_str().to_owned()),
                KeyValue::new("http.route", route.to_owned()),
            ])
            .start_with_context(&self.0, &parent);
        RequestTrace(parent.with_span(span))
    }
}

pub(super) struct RequestTrace(Context);

impl RequestTrace {
    pub(super) fn id(&self) -> TraceId {
        self.0.span().span_context().trace_id()
    }

    pub(super) async fn scope<F: Future>(&self, work: F) -> F::Output {
        work.with_context(self.0.clone()).await
    }

    pub(super) fn finish(self, headers: &mut HeaderMap, status: StatusCode) {
        let span = self.0.span();
        span.set_attribute(KeyValue::new(
            "http.response.status_code",
            i64::from(status.as_u16()),
        ));
        if status.is_server_error() {
            span.set_status(Status::error("server error"));
        }
        // Only the standardized parent is returned. Vendor trace state stays on internal links.
        let mut propagated = HeaderMap::new();
        TraceContextPropagator::new().inject_context(&self.0, &mut HeaderInjector(&mut propagated));
        if let Some(parent) = propagated.remove("traceparent") {
            headers.insert("traceparent", parent);
        }
        span.end();
    }
}
