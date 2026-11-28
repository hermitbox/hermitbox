# SPDX-License-Identifier: AGPL-3.0-only
"""Give the OpenAI Agents runner a read-only view of one directory in an existing sandbox."""
from agents import Agent, RunConfig, Runner
from hermitbox.ai.openai import hermitbox_tools


async def read_project(model, box):
    tools = hermitbox_tools(box, read_only=True, allow=["sandbox_read"], cwd="project")
    agent = Agent(name="Project reader", model=model, tools=tools)
    return await Runner.run(agent, "Read notes.txt.", max_turns=2, run_config=RunConfig(tracing_disabled=True))
