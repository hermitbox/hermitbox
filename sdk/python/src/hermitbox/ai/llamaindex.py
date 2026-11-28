# SPDX-License-Identifier: Apache-2.0
"""Native LlamaIndex function tools for one sandbox."""
from llama_index.core.tools import FunctionTool

from ._schema import argument_model
from .catalog import sandbox_tools


def hermitbox_tools(box, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    return [
        FunctionTool.from_defaults(name=bound.name, description=bound.description,
                                   fn_schema=argument_model(bound), async_fn=bound.invoke)
        for bound in sandbox_tools(box, read_only=read_only, allow=allow, cwd=cwd, commands=commands, ports=ports)
    ]
