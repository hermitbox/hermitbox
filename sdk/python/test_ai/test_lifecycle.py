# SPDX-License-Identifier: Apache-2.0
"""A fork goes through a snapshot belonging to the bound sandbox, with its caller-supplied idempotency key."""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from hermitbox.ai.catalog import sandbox_tools


class Lifecycle(unittest.IsolatedAsyncioTestCase):
    async def test_fork_refuses_foreign_snapshots(self):
        owned = SimpleNamespace(id="ours", fork=AsyncMock(return_value=SimpleNamespace(id="forked")))
        box = SimpleNamespace(id="box", snapshot=AsyncMock(return_value=owned), snapshots=AsyncMock(return_value=[owned]))
        tools = {tool.name:tool for tool in sandbox_tools(box)}
        self.assertEqual(await tools["sandbox_snapshot"].execute({}), {"id":"ours"})
        self.assertIn("error", await tools["sandbox_fork"].execute({"snapshot":"foreign"}))
        owned.fork.assert_not_awaited()
        self.assertEqual(await tools["sandbox_fork"].execute({"snapshot":"ours","key":"once"}), {"id":"forked"})
        owned.fork.assert_awaited_once_with(key="once")
        for selected in [sandbox_tools(box,read_only=True), sandbox_tools(box,cwd="project")]:
            self.assertFalse({"sandbox_sleep","sandbox_wake","sandbox_snapshot","sandbox_fork"} & {t.name for t in selected})
