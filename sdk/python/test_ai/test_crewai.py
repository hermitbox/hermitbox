# SPDX-License-Identifier: Apache-2.0
"""The actual CrewAI agent executes the sandbox tool and returns its observation."""
import json
from pathlib import Path
import runpy
import unittest
from types import SimpleNamespace

from crewai import BaseLLM
from hermitbox.ai.crewai import hermitbox_tools


class CrewAITools(unittest.IsolatedAsyncioTestCase):
    async def test_scripted_crew_agent_reads_the_scoped_file(self):
        paths, turns = [], []

        async def read(path):
            paths.append(path)
            yield b"All green"

        class Model(BaseLLM):
            def supports_function_calling(self):
                return False

            def call(self, messages, **kwargs):
                turns.append(messages)
                if len(turns) == 1:
                    return 'Thought: read the requested file\nAction: sandbox_read\nAction Input: {"path":"notes.txt"}'
                return "Thought: I have the answer\nFinal Answer: Ready."

            async def acall(self, messages, **kwargs):
                return self.call(messages, **kwargs)

        box = SimpleNamespace(files=SimpleNamespace(read_stream=read))
        selected = hermitbox_tools(box, read_only=True, allow=["sandbox_read", "sandbox_write"])
        self.assertEqual([tool.name for tool in selected], ["sandbox_read"])
        example = Path(__file__).resolve().parents[3] / "examples/ai-crewai/read_project.py"
        answer = await runpy.run_path(str(example))["read_project"](Model(model="scripted"), box)
        self.assertEqual(answer.raw, "Ready.")
        self.assertEqual(len(turns), 2)
        self.assertIn("All green", json.dumps(turns[-1]))
        self.assertEqual(paths, ["project/notes.txt"])
