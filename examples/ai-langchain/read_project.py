# SPDX-License-Identifier: AGPL-3.0-only
"""Use a LangGraph-backed LangChain agent with a sandbox and an existing chat model."""
from langchain.agents import create_agent
from hermitbox.ai.langchain import hermitbox_tools


async def read_project(model, box):
    tools = hermitbox_tools(box, cwd="project", read_only=True, allow=["sandbox_read"])
    agent = create_agent(model, tools=tools)
    return await agent.ainvoke({"messages": [{"role":"user","content":"Read notes.txt."}]},
                               {"recursion_limit":5})
