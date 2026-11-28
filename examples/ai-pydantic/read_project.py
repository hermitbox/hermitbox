# SPDX-License-Identifier: AGPL-3.0-only
"""Read one sandbox file with a Pydantic AI agent and a caller-supplied model."""
from pydantic_ai import Agent, UsageLimits
from hermitbox.ai.pydantic import hermitbox_tools


async def read_project(model, box):
    tools = hermitbox_tools(box, cwd="project", read_only=True, allow=["sandbox_read"])
    agent = Agent(model, tools=tools)
    return await agent.run("Read notes.txt.", usage_limits=UsageLimits(request_limit=2))
