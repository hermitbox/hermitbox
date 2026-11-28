# SPDX-License-Identifier: Apache-2.0
"""Structured sandbox tools accepted by LangChain and LangGraph."""
from langchain_core.tools import StructuredTool
from langgraph.runtime import get_runtime

from .catalog import sandbox_tools


def _structured_tool(bound):
    async def invoke(**args):
        runtime = get_runtime()
        return await bound.execute(args, on_output=runtime.stream_writer if runtime else None)

    return StructuredTool(name=bound.name, description=bound.description,
                          args_schema=bound.parameters, coroutine=invoke)


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [_structured_tool(bound) for bound in
            sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)]
