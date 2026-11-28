# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: Apache-2.0
"""W3C context on the HTTP pools used by both the public API and sandbox agents."""
from contextlib import contextmanager

import httpx
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

_standalone = TracerProvider(shutdown_on_exit=False).get_tracer("hermitbox.sdk")
_propagation = TraceContextTextMapPropagator()
_trace_key = "hermitbox.trace_id"


@contextmanager
def _request_span(request):
    options = {"kind": trace.SpanKind.CLIENT, "attributes": {"http.request.method": request.method}}
    span = trace.get_tracer("hermitbox.sdk").start_span("hermitbox request", **options)
    span_id = span.get_span_context()
    if not span_id.is_valid or span_id.span_id == trace.get_current_span().get_span_context().span_id:
        span.end()
        span = _standalone.start_span("hermitbox request", **options)
    with trace.use_span(span, end_on_exit=True, record_exception=False, set_status_on_exception=False):
        _propagation.inject(request.headers)
        trace_id = trace.format_trace_id(span.get_span_context().trace_id)
        try:
            yield span
        except httpx.RequestError as error:
            error.trace_id = trace_id
            span.set_status(trace.StatusCode.ERROR)
            raise


def _received(response, span):
    span.set_attribute("http.response.status_code", response.status_code)
    if not response.is_success:
        span.set_status(trace.StatusCode.ERROR)
    response.extensions[_trace_key] = trace.format_trace_id(span.get_span_context().trace_id)
    return response


class Client(httpx.Client):
    def send(self, request, **kwargs):
        with _request_span(request) as span:
            return _received(super().send(request, **kwargs), span)


class AsyncClient(httpx.AsyncClient):
    async def send(self, request, **kwargs):
        with _request_span(request) as span:
            return _received(await super().send(request, **kwargs), span)
