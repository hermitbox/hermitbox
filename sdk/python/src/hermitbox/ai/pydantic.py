# SPDX-License-Identifier: Apache-2.0
"""Pydantic AI tools from the sandbox catalog's JSON Schema."""
from pydantic_ai import Tool

from .catalog import sandbox_tools


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [Tool.from_schema(bound.invoke, name=bound.name, description=bound.description,
                             json_schema=bound.parameters)
            for bound in sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)]
