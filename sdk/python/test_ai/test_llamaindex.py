# SPDX-License-Identifier: Apache-2.0
"""Verify both turns of a native LlamaIndex function-calling workflow."""
from pathlib import Path
import runpy
import unittest
from types import SimpleNamespace

from llama_index.core.base.llms.types import ChatMessage, MessageRole, ToolCallBlock
from llama_index.core.llms.mock import MockFunctionCallingLLM
from hermitbox.ai.llamaindex import hermitbox_tools


class LlamaIndex(unittest.IsolatedAsyncioTestCase):
    async def test_function_agent_reads_from_the_bound_directory(self):
        paths, turns = [], []

        async def read(path):
            paths.append(path)
            yield b"Green build"

        box = SimpleNamespace(files=SimpleNamespace(read_stream=read))
        tools = hermitbox_tools(box, read_only=True, allow=["sandbox_read", "sandbox_write"])
        self.assertEqual([tool.metadata.name for tool in tools], ["sandbox_read"])
        self.assertEqual(tools[0].metadata.fn_schema.model_json_schema()["required"], ["path"])

        def respond(messages, **kwargs):
            turns.append(messages)
            self.assertEqual([t.metadata.name for t in kwargs["tools"]], ["sandbox_read"])
            if len(turns) == 1:
                call = ToolCallBlock(tool_name="sandbox_read", tool_kwargs={"path":"notes.txt"}, tool_call_id="read-1")
                return ChatMessage(role=MessageRole.ASSISTANT, blocks=[call])
            self.assertIn("Green build", messages[-1].content)
            return ChatMessage(role=MessageRole.ASSISTANT, content="Ready.")

        example = Path(__file__).resolve().parents[3] / "examples/ai-llamaindex/read_project.py"
        model = MockFunctionCallingLLM(response_generator=respond)
        answer = await runpy.run_path(str(example))["read_project"](model, box)
        self.assertEqual(str(answer), "Ready.")
        self.assertEqual(paths, ["project/notes.txt"])
        self.assertEqual(len(turns), 2)
