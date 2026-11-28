# SPDX-License-Identifier: AGPL-3.0-only
from google.adk.agents import Agent
from google.adk.runners import InMemoryRunner
from google.genai import types

from hermitbox.ai.adk import hermitbox_tools


async def read_project(model, box):
    tools = hermitbox_tools(box, read_only=True, allow=["sandbox_read"], cwd="project")
    agent = Agent(name="reader", model=model, tools=tools)
    async with InMemoryRunner(agent=agent, app_name="reader") as runner:
        session = await runner.session_service.create_session(app_name="reader", user_id="reader")
        request = types.Content(role="user", parts=[types.Part.from_text(text="Read notes.txt.")])
        answer = None
        async for event in runner.run_async(user_id="reader", session_id=session.id, new_message=request):
            if event.is_final_response() and event.content:
                answer = "".join(part.text or "" for part in event.content.parts)
        if answer is not None:
            return answer
    raise RuntimeError("Agent ended without a final response")
