# SPDX-License-Identifier: Apache-2.0
"""CrewAI tools bound to an asynchronous sandbox."""
from crewai.tools.base_tool import Tool

from ._schema import argument_model
from .catalog import sandbox_tools


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [
        Tool(name=bound.name, description=bound.description, args_schema=argument_model(bound), func=bound.invoke)
        for bound in sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)
    ]
