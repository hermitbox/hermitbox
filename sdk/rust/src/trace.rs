// SPDX-License-Identifier: Apache-2.0
//! W3C trace context propagation on every HTTP request. Joins an active OpenTelemetry trace when
//! one is configured, and falls back to a standalone tracer provider so errors always report a
//! valid W3C trace ID even without a collector installed.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::OnceLock;

use opentelemetry::propagation::{Injector, TextMapPropagator};
use opentelemetry::trace::{
    FutureExt, Span, SpanKind, Status, TraceContextExt, Tracer, TracerProvider as _,
};
use opentelemetry::{Context, KeyValue, global};
use opentelemetry_sdk::propagation::TraceContextPropagator;
use opentelemetry_sdk::trace::SdkTracerProvider;

use crate::error::Result;

fn standalone_provider() -> &'static SdkTracerProvider {
    static PROVIDER: OnceLock<SdkTracerProvider> = OnceLock::new();
    PROVIDER.get_or_init(|| SdkTracerProvider::builder().build())
}

struct MapInjector<'a>(&'a mut BTreeMap<String, String>);

impl Injector for MapInjector<'_> {
    fn set(&mut self, key: &str, value: String) {
        self.0.insert(key.to_owned(), value);
    }
}

/// Start a W3C client span, inject `traceparent` (and `tracestate`) headers, run `send`, and
/// attach the request's trace ID to any returned `HermitboxError`.
pub(crate) async fn traced_request<T, F, Fut>(method: &str, send: F) -> Result<T>
where
    F: FnOnce(BTreeMap<String, String>, String) -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let parent = Context::current();
    let parent_span_id = parent.span().span_context().span_id();
    let global_tracer = global::tracer("hermitbox.sdk");
    let mut span = global_tracer
        .span_builder("hermitbox request")
        .with_kind(SpanKind::Client)
        .with_attributes([KeyValue::new("http.request.method", method.to_owned())])
        .start_with_context(&global_tracer, &parent);

    let use_standalone = !span.span_context().is_valid()
        || (parent.span().span_context().is_valid()
            && span.span_context().span_id() == parent_span_id);

    let (trace_id, headers, cx) = if use_standalone {
        span.end();
        let tracer = standalone_provider().tracer("hermitbox.sdk");
        let standalone_span = tracer
            .span_builder("hermitbox request")
            .with_kind(SpanKind::Client)
            .with_attributes([KeyValue::new("http.request.method", method.to_owned())])
            .start_with_context(&tracer, &parent);
        let trace_id = standalone_span.span_context().trace_id().to_string();
        let cx = parent.with_span(standalone_span);
        let headers = inject_headers(&cx);
        (trace_id, headers, cx)
    } else {
        let trace_id = span.span_context().trace_id().to_string();
        let cx = parent.with_span(span);
        let headers = inject_headers(&cx);
        (trace_id, headers, cx)
    };

    let outcome = send(headers, trace_id.clone())
        .with_context(cx.clone())
        .await;
    let active = cx.span();
    match outcome {
        Ok(value) => {
            active.end();
            Ok(value)
        }
        Err(error) => {
            active.set_status(Status::error(error.message.clone()));
            active.end();
            Err(error.with_trace_id(trace_id))
        }
    }
}

fn inject_headers(cx: &Context) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::new();
    TraceContextPropagator::new().inject_context(cx, &mut MapInjector(&mut headers));
    headers
}
