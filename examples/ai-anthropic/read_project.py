# SPDX-License-Identifier: AGPL-3.0-only
"""Read one file under project/ with an existing AsyncAnthropic client and hermitbox sandbox."""
from hermitbox.ai.anthropic import hermitbox_tools


async def read_project(client, model, box):
    tools = hermitbox_tools(box, read_only=True, allow=["sandbox_read"], cwd="project")
    runner = client.beta.messages.tool_runner(
        model=model, thread=False, max_tokens=128, max_iterations=2,
        messages=[{"role": "user", "content": "Read notes.txt."}], tools=tools,
    )
    return await runner.until_done()
