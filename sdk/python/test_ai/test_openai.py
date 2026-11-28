# SPDX-License-Identifier: Apache-2.0
"""Run an OpenAI Agents model locally and check its second turn receives the bounded file result."""
import json
from pathlib import Path
import runpy
import unittest
from types import SimpleNamespace

from agents import Model, ModelResponse, Usage
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText
from hermitbox.ai.openai import hermitbox_tools


class Agents(unittest.IsolatedAsyncioTestCase):
    async def test_runner_returns_file_result_to_model(self):
        paths = []
        async def read(path):
            paths.append(path)
            yield b"Release notes"

        box = SimpleNamespace(files=SimpleNamespace(read_stream=read))
        definitions = hermitbox_tools(box, read_only=True, allow=["sandbox_read", "sandbox_write"], cwd="project")
        self.assertEqual([tool.name for tool in definitions], ["sandbox_read"])
        self.assertEqual(definitions[0].params_json_schema["required"], ["path"])
        listing = next(tool for tool in hermitbox_tools(box) if tool.name == "sandbox_list_files")
        self.assertEqual(listing.params_json_schema["required"], [])
        self.assertFalse(listing.strict_json_schema)
        turns = []

        class Scripted(Model):
            async def get_response(model, system_instructions, input, model_settings, tools,
                                   output_schema, handoffs, tracing, **kwargs):
                self.assertEqual([tool.name for tool in tools], ["sandbox_read"])
                turns.append(input)
                if len(turns) == 1:
                    item = ResponseFunctionToolCall(type="function_call", name="sandbox_read",
                                                   arguments=json.dumps({"path":"notes.txt"}), call_id="read-1")
                else:
                    self.assertIn("Release notes", json.dumps(input))
                    item = ResponseOutputMessage(id="done", type="message", role="assistant", status="completed",
                                                content=[ResponseOutputText(text="Ready.", type="output_text", annotations=[])])
                return ModelResponse(output=[item], usage=Usage(), response_id=None)

            def stream_response(self, *args, **kwargs):
                raise AssertionError("Unexpected model stream")

        example = Path(__file__).resolve().parents[3] / "examples/ai-openai/read_project.py"
        result = await runpy.run_path(str(example))["read_project"](Scripted(), box)
        self.assertEqual(result.final_output, "Ready.")
        self.assertEqual(len(turns), 2)
        self.assertEqual(paths, ["project/notes.txt"])
