# SPDX-License-Identifier: Apache-2.0
"""Run Google's model-driven function-calling loop against a scoped sandbox."""
from pathlib import Path
import runpy
import unittest
from types import SimpleNamespace

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types
from hermitbox.ai.adk import hermitbox_tools


class GoogleADK(unittest.IsolatedAsyncioTestCase):
    async def test_agent_consumes_the_sandbox_result(self):
        paths, observations = [], []

        async def read(path):
            paths.append(path)
            yield b"Release ready"

        class Model(BaseLlm):
            async def generate_content_async(self, llm_request, stream=False):
                declarations = [d.name for t in llm_request.config.tools for d in t.function_declarations]
                observations.append(declarations)
                if len(observations) == 1:
                    part = types.Part.from_function_call(name="sandbox_read", args={"path":"notes.txt"})
                else:
                    response = llm_request.contents[-1].parts[0].function_response
                    observations.append(response.response)
                    part = types.Part.from_text(text="Ready.")
                yield LlmResponse(content=types.Content(role="model", parts=[part]))

        box = SimpleNamespace(files=SimpleNamespace(read_stream=read))
        selected = hermitbox_tools(box, read_only=True, allow=["sandbox_read", "sandbox_write"])
        self.assertEqual([tool.name for tool in selected], ["sandbox_read"])
        example = Path(__file__).resolve().parents[3] / "examples/ai-adk/read_project.py"
        answer = await runpy.run_path(str(example))["read_project"](Model(model="scripted"), box)
        self.assertEqual(answer, "Ready.")
        self.assertEqual(observations, [["sandbox_read"], ["sandbox_read"], {"text":"Release ready"}])
        self.assertEqual(paths, ["project/notes.txt"])
