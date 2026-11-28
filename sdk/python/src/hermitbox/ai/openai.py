# SPDX-License-Identifier: Apache-2.0
"""Native OpenAI Agents function tools backed by one asynchronous sandbox."""
import json

from agents import FunctionTool

from .catalog import sandbox_tools


def _function(bound):
    async def invoke(context, raw):
        try:
            args = json.loads(raw)
        except ValueError:
            return json.dumps({"error": "Invalid tool arguments"})
        return json.dumps(await bound.execute(args), ensure_ascii=False)

    return FunctionTool(name=bound.name, description=bound.description,
                        params_json_schema=bound.parameters, on_invoke_tool=invoke,
                        strict_json_schema=False)


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [_function(bound) for bound in sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)]
