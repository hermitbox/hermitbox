# SPDX-License-Identifier: Apache-2.0
"""Pass a sandbox file through Pydantic AI's model request and tool-result messages."""
from pathlib import Path
import runpy
import unittest
from types import SimpleNamespace

from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from hermitbox.ai.pydantic import hermitbox_tools


class Pydantic(unittest.IsolatedAsyncioTestCase):
    async def test_scripted_agent_uses_its_bound_read_tool(self):
        paths = []
        turns = []
        async def read(path):
            paths.append(path)
            yield b"Version one"
        box = SimpleNamespace(files=SimpleNamespace(read_stream=read))
        def respond(messages, info):
            self.assertEqual([tool.name for tool in info.function_tools], ["sandbox_read"])
            turns.append(messages)
            if len(turns) == 1:
                return ModelResponse(parts=[ToolCallPart(tool_name="sandbox_read", args={"path":"notes.txt"})])
            result = next(part for part in messages[-1].parts if isinstance(part, ToolReturnPart))
            self.assertEqual(result.content, {"text":"Version one"})
            return ModelResponse(parts=[TextPart("Read it.")])
        selected = hermitbox_tools(box, read_only=True, allow=["sandbox_read", "sandbox_write"])
        self.assertEqual([tool.name for tool in selected], ["sandbox_read"])
        example = Path(__file__).resolve().parents[3] / "examples/ai-pydantic/read_project.py"
        result = await runpy.run_path(str(example))["read_project"](FunctionModel(respond), box)
        self.assertEqual(result.output, "Read it.")
        self.assertEqual(paths, ["project/notes.txt"])
        self.assertEqual(len(turns), 2)
