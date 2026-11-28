# SPDX-License-Identifier: Apache-2.0
"""Bounded, process-scoped UTF-8 log decoding for both HTTP transports."""
import base64
import codecs
from datetime import datetime, timezone

from .generated.defaults import SDK_DEFAULTS


class _Channel:
    def __init__(self, at):
        self.at = at
        self.text = ""
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")


class Decoder:
    def __init__(self, *, tail=None, since=None, follow=False):
        if tail is not None and (not isinstance(tail, int) or tail < 0):
            raise ValueError("tail is a non-negative integer")
        self.tail = tail
        self.since = (datetime.fromisoformat(since.replace("Z", "+00:00")).timestamp()
                      * SDK_DEFAULTS["secondMs"] if since else float("-inf"))
        self.follow = follow
        self.channels = {}
        self.buffered = 0

    def _line(self, key, at, text):
        if at < self.since:
            return []
        timestamp = datetime.fromtimestamp(at / SDK_DEFAULTS["secondMs"], timezone.utc)
        return [{"process": key[0], "ts": timestamp.isoformat().replace("+00:00", "Z"),
                 "stream": key[1], "line": text}]

    def _flush(self, key):
        state = self.channels.pop(key, None)
        if state is None:
            return []
        self.buffered -= len(state.text)
        text = state.text + state.decoder.decode(b"", final=True)
        return self._line(key, state.at, text) if text else []

    def chunk(self, chunk):
        # An earlier agent's chunk names no process.
        process, stream = chunk.get("process", SDK_DEFAULTS["logProcess"]), chunk["stream"]
        if stream in ("end", "gap"):
            lines = self._flush((process, "stdout")) + self._flush((process, "stderr"))
            return lines if stream == "end" else [self._gap()]
        if stream not in ("stdout", "stderr"):
            raise ValueError("Unknown log stream")
        key = (process, stream)
        if key not in self.channels:
            self.channels[key] = _Channel(chunk["at"])
        state = self.channels[key]
        self.buffered -= len(state.text)
        if not state.text and not state.decoder.getstate()[0]:
            state.at = chunk["at"]
        state.text += state.decoder.decode(base64.b64decode(chunk["bytes"], validate=True))
        lines = []
        limit = SDK_DEFAULTS["captureBytes"]
        end = state.text.find("\n")
        while end >= 0 or len(state.text) >= limit:
            size = min(end, limit) if end >= 0 else limit
            lines.extend(self._line(key, state.at, state.text[:size].removesuffix("\r")))
            state.text = state.text[size + (end == size):]
            state.at = chunk["at"]
            end = state.text.find("\n")
        self.buffered += len(state.text)
        while self.buffered > limit or len(self.channels) > 512:
            lines.extend(self._flush(next(iter(self.channels))))
        return lines

    def flush(self):
        return [line for key in list(self.channels) for line in self._flush(key)]

    @staticmethod
    def _gap():
        return {"event": "gap", "reason": "Agent log history or subscriber output was truncated"}

    def frame(self, frame):
        if frame["type"] == "replay":
            lines = [line for chunk in frame["chunks"] for line in self.chunk(chunk)]
            if not self.follow:
                lines.extend(self.flush())
            return lines if self.tail is None else lines[-self.tail:] if self.tail else []
        if frame["type"] == "chunk":
            return self.chunk(frame["chunk"])
        self.channels.clear()
        self.buffered = 0
        return [self._gap()]

    def finish(self):
        return self.flush() if self.follow else []
