# SPDX-License-Identifier: Apache-2.0
"""Use Anthropic's real two-turn runner with local HTTP peers for both clients."""
import json
from pathlib import Path
import runpy
import unittest

import httpx
import httpx2
from anthropic import AsyncAnthropic
from hermitbox import Hermitbox
from hermitbox.ai.anthropic import hermitbox_tools


class Messages(unittest.IsolatedAsyncioTestCase):
    async def test_runner_reads_from_only_the_bound_directory(self):
        paths = []
        turns = []
        def control(request):
            if request.url.path == "/v1/sandboxes/box":
                return httpx.Response(200, json={
                    "id":"box", "project":"demo", "state":"sleeping", "isolation":"process", "network":"internet",
                    "node":None, "epoch":None, "endpoints":[], "usage":None, "issues":[],
                    "createdAt":"", "updatedAt":"", "expiresAt":None,
                })
            self.assertEqual(request.url.path, "/v1/sandboxes/box/data/content")
            paths.append(request.url.params["path"])
            return httpx.Response(200, content=b"All checks passed")

        def model(request):
            body = json.loads(request.content)
            self.assertEqual([tool["name"] for tool in body["tools"]], ["sandbox_read"])
            turns.append(body["messages"])
            done = len(turns) == 2
            if done:
                self.assertIn("All checks passed", json.dumps(turns[-1][-1]))
            return httpx2.Response(200, json={
                "id":f"turn-{len(turns)}", "type":"message", "role":"assistant", "model":"scripted",
                "content": ([{"type":"text", "text":"Ready."}] if done else
                            [{"type":"tool_use", "id":"file", "name":"sandbox_read", "input":{"path":"notes.txt"}}]),
                "stop_reason":"end_turn" if done else "tool_use", "stop_sequence":None,
                "usage":{"input_tokens":0, "output_tokens":0},
            })

        async with Hermitbox(url="http://control.test", key="fixture", transport=httpx.MockTransport(control)) as hermitbox:
            box = await hermitbox.sandbox("box", wake=False)
            tools = hermitbox_tools(box, cwd="project", read_only=True, allow=["sandbox_read", "sandbox_write"])
            self.assertEqual([tool.name for tool in tools], ["sandbox_read"])
            for args in [{"path":"../outside"}, {"path":"/outside"}, {"path":"ok","sandbox":"foreign"}]:
                self.assertIn("error", json.loads(await tools[0].call(args)))
            self.assertEqual(paths, [])
            async with AsyncAnthropic(api_key="scripted", base_url="http://model.test",
                                      http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(model))) as messages:
                example = Path(__file__).resolve().parents[3] / "examples/ai-anthropic/read_project.py"
                result = await runpy.run_path(str(example))["read_project"](messages, "scripted", box)
            self.assertEqual(result.content[0].text, "Ready.")
        self.assertEqual(len(turns), 2)
        self.assertEqual(paths, ["project/notes.txt"])
