# SPDX-License-Identifier: Apache-2.0
"""Present a generated tool schema to frameworks that require a Pydantic model."""
from typing import Any

from jsonschema import Draft7Validator
from pydantic import BaseModel, ConfigDict, Field, create_model, model_validator


def argument_model(tool):
    schema = tool.parameters
    validator = Draft7Validator(schema)

    class Arguments(BaseModel):
        model_config = ConfigDict(extra="forbid")

        @classmethod
        def __get_pydantic_json_schema__(cls, core_schema, handler):
            return dict(schema)

        @model_validator(mode="before")
        @classmethod
        def check_arguments(cls, values):
            if not validator.is_valid(values):
                raise ValueError("Invalid tool arguments")
            return values

    required = set(schema.get("required", []))
    fields = {
        name: (Any, ... if name in required else Field(default=spec.get("default"), exclude_if=lambda value: value is None))
        for name, spec in schema["properties"].items()
    }
    return create_model(tool.name + "_arguments", __base__=Arguments, **fields)
