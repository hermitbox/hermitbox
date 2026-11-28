# SPDX-License-Identifier: Apache-2.0
"""Sandbox-bound operations shared by the Python adapters."""
import codecs
import json
from contextlib import aclosing
from dataclasses import dataclass
from importlib.resources import files

from jsonschema import Draft7Validator

from ..generated.defaults import SDK_DEFAULTS
from ..handles import AsyncSandbox
from .process import ProjectProcesses


def _path(directory, name):
    parts = []
    for value in (directory, name):
        if not isinstance(value, str) or value.startswith("/") or "\0" in value or ".." in value.split("/"):
            raise ValueError("Expected a path inside the selected sandbox directory")
        parts.extend(part for part in value.split("/") if part and part != ".")
    return "/".join(parts) or "."


def _bounded(rows, path, method):
    entries = []
    used = 0
    for row in rows:
        used += len(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode()) + 1
        if used > SDK_DEFAULTS["fileChunkBytes"]:
            return {"entries": entries, "truncated": True, "path": path,
                    "note": f"Use sandbox.files.{method} for the full result."}
        entries.append(row)
    return {"entries": entries}


async def _read(box, path):
    remaining = SDK_DEFAULTS["fileChunkBytes"]
    decoder = codecs.getincrementaldecoder("utf-8")()
    parts = []
    async with aclosing(box.files.read_stream(path)) as source:
        async for chunk in source:
            parts.append(decoder.decode(chunk[:remaining]))
            if len(chunk) > remaining:
                return {"text": "".join(parts), "truncated": True, "path": path,
                        "note": "Read the full file with sandbox.files.read_stream(path)."}
            remaining -= len(chunk)
    parts.append(decoder.decode(b"", final=True))
    return {"text": "".join(parts)}


@dataclass(frozen=True)
class BoundTool:
    name: str
    description: str
    parameters: dict
    _box: AsyncSandbox
    _directory: str
    _processes: ProjectProcesses

    async def invoke(self, **args):
        return await self.execute(args)

    async def execute(self, args, *, on_output=None):
        if not Draft7Validator(self.parameters).is_valid(args):
            return {"error": "Invalid tool arguments"}
        try:
            if self.name in ("sandbox_run", "sandbox_start", "sandbox_output", "sandbox_expose"):
                return await self._processes.execute(self.name, args, on_output)
            if self.name == "sandbox_snapshot":
                return {"id": (await self._box.snapshot()).id}
            if self.name == "sandbox_fork":
                snapshots = await self._box.snapshots()
                owned = next((record for record in snapshots if record.id == args["snapshot"]), None)
                if owned is None:
                    return {"error":"Snapshot does not belong to this sandbox"}
                return {"id": (await owned.fork(key=args.get("key"))).id}
            if self.name in ("sandbox_sleep", "sandbox_wake"):
                box = await self._box.sleep() if self.name == "sandbox_sleep" else await self._box.wake()
                return {"id":box.id, "state":box.state}
            path = _path(self._directory, args.get("path", "."))
            if self.name == "sandbox_read":
                return await _read(self._box, path)
            if self.name == "sandbox_write":
                await self._box.files.write(path, args["text"])
                return {"written": True}
            if self.name == "sandbox_list_files":
                return _bounded(await self._box.files.list(path), path, "list")
            if self.name == "sandbox_search":
                matches = await self._box.files.grep(args["pattern"], paths=[path])
                prefix = "" if self._directory == "." else self._directory + "/"
                def relative(match):
                    name = match["path"]
                    if name == self._directory:
                        return {**match, "path": "."}
                    if not name.startswith(prefix):
                        raise ValueError("Search returned a path outside the selected directory")
                    return {**match, "path": _path(".", name[len(prefix):])}
                return _bounded((relative(match) for match in matches), path, "grep")
            raise ValueError("Unsupported sandbox tool")
        except Exception as error:
            return {"error": str(error)}


def sandbox_tools(box: AsyncSandbox, *, read_only=False, allow=None, cwd=".", commands=(), ports=()):
    directory = _path(".", cwd)
    processes = ProjectProcesses(box, commands, ports)
    definitions = json.loads(files(__package__).joinpath("tools.json").read_text(encoding="utf-8"))
    allowed = None if allow is None else frozenset(allow)
    return [BoundTool(name, tool["description"], tool["parameters"], box, directory, processes)
            for name, tool in definitions.items()
            if processes.offers(name) and (directory == "." or tool["scope"] == "directory") and (not read_only or tool["readOnly"])
            and (allowed is None or name in allowed)]
