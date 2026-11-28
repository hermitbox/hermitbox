# SPDX-License-Identifier: AGPL-3.0-only
from llama_index.core.agent.workflow import FunctionAgent
from hermitbox.ai.llamaindex import hermitbox_tools


async def read_project(model, box):
    tools = hermitbox_tools(box, read_only=True, allow=["sandbox_read"], cwd="project")
    agent = FunctionAgent(llm=model, tools=tools, streaming=False)
    return await agent.run(user_msg="Read notes.txt.", max_iterations=3)
