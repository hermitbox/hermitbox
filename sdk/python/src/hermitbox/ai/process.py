# SPDX-License-Identifier: Apache-2.0
"""Project tasks and preview ports selected by the application for this sandbox."""
import asyncio
from contextlib import aclosing

from ..generated.defaults import SDK_DEFAULTS


async def _output(process, on_output):
    remaining = SDK_DEFAULTS["fileChunkBytes"]
    captured = {"stdout": "", "stderr": "", "truncated": False}
    exited = False
    try:
        async with aclosing(process.run_events()) as events:
            async for event in events:
                stream = event["type"]
                if stream == "exit":
                    exited = True
                    status = {key: value for key, value in event.items() if key != "type"}
                    if status.get("stdoutTruncated") or status.get("stderrTruncated"):
                        captured["truncated"] = True
                    if captured["truncated"]:
                        captured["note"] = "Read this process’s retained output with sandbox.processes() and its events stream."
                    return {"id": process.id, **status, **captured}
                data = event["data"].encode("utf-8")
                kept = data[:remaining]
                text = kept.decode("utf-8", errors="ignore")
                captured[stream] += text
                remaining -= len(kept)
                captured["truncated"] |= event["truncated"] or len(data) > len(kept)
                if text and on_output:
                    on_output({"id": process.id, "stream": stream, "data": text})
        raise ValueError("Process output ended before the exit status")
    finally:
        if not exited:
            await process.kill()


class ProjectProcesses:
    def __init__(self, box, commands, ports):
        self.box = box
        self.commands = frozenset(tuple(command) for command in commands)
        self.ports = frozenset(ports)
        self.started = {}

    def offers(self, name):
        if name == "sandbox_expose":
            return bool(self.ports)
        if name in ("sandbox_run", "sandbox_start", "sandbox_output"):
            return bool(self.commands)
        return True

    async def execute(self, name, args, on_output=None):
        if name == "sandbox_expose":
            if args["port"] not in self.ports:
                raise ValueError("Port is outside the selected project previews")
            return {"url": await self.box.expose(args["port"])}
        if name == "sandbox_output":
            process = self.started.get(args["process"])
            if process is None:
                raise ValueError("Process was not started by these tools")
            return await _output(process, on_output)
        command = args["command"]
        if tuple(command) not in self.commands:
            raise ValueError("Command is outside the selected project tasks")
        background = name == "sandbox_start"
        options = {} if background else {"timeout": SDK_DEFAULTS["runTimeoutSeconds"]}
        admission = asyncio.create_task(self.box.spawn(command, **options))
        try:
            process = await asyncio.shield(admission)
        except asyncio.CancelledError:
            # The server can admit the command while its response is on the wire.
            process = await admission
            await process.kill()
            raise
        if background:
            self.started[process.id] = process
            return {"id": process.id}
        return await _output(process, on_output)
