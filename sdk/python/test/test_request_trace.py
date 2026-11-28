# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: Apache-2.0
"""The public clients report the exact trace IDs they sent, including without a collector."""
import unittest
from http import HTTPStatus

import httpx

from hermitbox import Hermitbox, HermitboxError
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider


class TraceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.parents = []

    def refuse(self, request):
        self.parents.append(request.headers.get("traceparent"))
        return httpx.Response(HTTPStatus.SERVICE_UNAVAILABLE,
                              json={"error": {"code": "no_room", "message": "No room"}})

    def assert_trace(self, error):
        self.assertEqual(len(self.parents), 1)
        self.assertIsInstance(self.parents[0], str)
        self.assertRegex(self.parents[0], r"^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$")
        trace_id = self.parents[0].split("-")[1]
        self.assertNotEqual(trace_id, "0" * 32)
        self.assertEqual(error.trace_id, trace_id)

    def test_sync_refusal_reports_trace(self):
        with Hermitbox(url="https://hermitbox.test", key="fixture", transport=httpx.MockTransport(self.refuse)) as client:
            with self.assertRaises(HermitboxError) as caught:
                client.sandbox(image="alpine")
        self.assert_trace(caught.exception)

    async def test_async_refusal_reports_trace(self):
        async with Hermitbox(url="https://hermitbox.test", key="fixture", transport=httpx.MockTransport(self.refuse)) as client:
            with self.assertRaises(HermitboxError) as caught:
                await client.sandbox(image="alpine")
        self.assert_trace(caught.exception)

    def test_request_joins_existing_application_span(self):
        provider = TracerProvider(shutdown_on_exit=False)
        try:
            with provider.get_tracer("application").start_as_current_span("operation") as span:
                self.test_sync_refusal_reports_trace()
                outgoing = self.parents[0].split("-")
                self.assertEqual(outgoing[1], trace.format_trace_id(span.get_span_context().trace_id))
                self.assertNotEqual(outgoing[2], trace.format_span_id(span.get_span_context().span_id))
        finally:
            provider.shutdown()
