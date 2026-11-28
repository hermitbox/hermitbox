# SPDX-License-Identifier: Apache-2.0
"""Native function declarations and execution for the Google Agent Development Kit."""
from google.adk.tools.base_tool import BaseTool
from google.genai import types

from .catalog import sandbox_tools


class _SandboxTool(BaseTool):
    def __init__(self, bound):
        super().__init__(name=bound.name, description=bound.description)
        self._bound = bound

    def _get_declaration(self):
        return types.FunctionDeclaration(name=self.name, description=self.description,
                                         parameters_json_schema=self._bound.parameters)

    async def run_async(self, *, args, tool_context):
        return await self._bound.execute(args)


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [_SandboxTool(bound) for bound in sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)]
