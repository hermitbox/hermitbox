# SPDX-License-Identifier: AGPL-3.0-only
from crewai import Agent
from hermitbox.ai.crewai import hermitbox_tools


async def read_project(model, box):
    tools = hermitbox_tools(box, read_only=True, allow=["sandbox_read"], cwd="project")
    agent = Agent(role="Project reader", goal="Read notes.txt.", backstory="You read project notes.",
                  llm=model, tools=tools, max_iter=3, allow_delegation=False)
    return await agent.akickoff("Read notes.txt.")
