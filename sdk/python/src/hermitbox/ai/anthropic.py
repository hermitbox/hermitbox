# SPDX-License-Identifier: Apache-2.0
"""Native runnable tools for the asynchronous Anthropic Messages client."""
import json

from anthropic.lib.tools import BetaAsyncBuiltinFunctionTool

from .catalog import sandbox_tools


class _MessagesTool(BetaAsyncBuiltinFunctionTool):
    def __init__(self, bound):
        self.bound = bound

    def to_dict(self):
        return {"name": self.bound.name, "description": self.bound.description,
                "input_schema": self.bound.parameters}

    async def call(self, input):
        return json.dumps(await self.bound.execute(input), ensure_ascii=False)


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [_MessagesTool(bound) for bound in sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)]
