# SPDX-License-Identifier: Apache-2.0
"""Exercise bounded process output, exact task selection and framework cancellation."""
import asyncio
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

from hermitbox.ai.catalog import sandbox_tools
from hermitbox.generated.defaults import SDK_DEFAULTS


class ScopedProcesses(unittest.IsolatedAsyncioTestCase):
    async def test_failed_progress_writer_stops_its_running_task(self):
        async def events():
            yield {"type": "stdout", "data": "running", "truncated": False}
            yield {"type": "exit", "code": 0}
        def failed_writer(_):
            raise RuntimeError("Framework output closed")
        process = SimpleNamespace(id="p1", run_events=events, kill=AsyncMock())
        box = SimpleNamespace(spawn=AsyncMock(return_value=process))
        tool, = sandbox_tools(box, commands=[["project-test"]], allow=["sandbox_run"])
        result = await tool.execute({"command": ["project-test"]}, on_output=failed_writer)
        self.assertEqual(result, {"error": "Framework output closed"})
        process.kill.assert_awaited_once()

    async def test_commands_ports_and_output_are_scoped_and_bounded(self):
        chunk = "a" * SDK_DEFAULTS["fileChunkBytes"]
        async def events():
            yield {"type": "stdout", "data":chunk + "overflow", "truncated":False}
            yield {"type": "exit", "code":0}
        proc = SimpleNamespace(id="p1", run_events=events, kill=AsyncMock())
        box = SimpleNamespace(spawn=AsyncMock(return_value=proc), expose=AsyncMock(return_value="http://preview.test/"))
        options = {"commands":[["project-test", "--offline"]], "ports":[8080]}
        for opts in ({}, {**options, "read_only":True}, {**options, "cwd":"project"}):
            self.assertFalse({"sandbox_run", "sandbox_expose"} & {tool.name for tool in sandbox_tools(box, **opts)})
        tools = {tool.name:tool for tool in sandbox_tools(box, **options)}
        self.assertIn("error", await tools["sandbox_run"].invoke(command=["other"]))
        self.assertIn("error", await tools["sandbox_expose"].invoke(port=3000))
        self.assertIn("error", await tools["sandbox_output"].invoke(process="foreign"))
        self.assertEqual(await tools["sandbox_expose"].invoke(port=8080), {"url":"http://preview.test/"})
        self.assertEqual(await tools["sandbox_start"].invoke(command=options["commands"][0]), {"id":"p1"})
        read = await tools["sandbox_output"].invoke(process="p1")
        self.assertEqual((read["stdout"], read["code"], read["truncated"]), (chunk, 0, True))
        self.assertEqual(await tools["sandbox_run"].invoke(command=options["commands"][0]), read)

    async def test_cancelling_during_spawn_kills_the_new_process(self):
        started, admitted = asyncio.Event(), asyncio.Event()
        proc = SimpleNamespace(id="p1", kill=AsyncMock())
        async def spawn(*args, **kwargs):
            started.set()
            await admitted.wait()
            return proc
        tools = {tool.name:tool for tool in sandbox_tools(SimpleNamespace(spawn=spawn), commands=[["project-test"]])}
        task = asyncio.create_task(tools["sandbox_run"].invoke(command=["project-test"]))
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        admitted.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        proc.kill.assert_awaited_once()
