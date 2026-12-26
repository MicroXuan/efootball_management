"""Bounded SSE reader. The durable cursor is advanced by BridgeRuntime, never by the socket."""

from __future__ import annotations

import json
import threading
from queue import Empty, Full, Queue
from typing import Any

import httpx


def cursor(value: object) -> int:
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal() or len(value) > 19:
        raise RuntimeError("AGENT_CURSOR_INVALID")
    return int(value)


class AgentEvents:
    def __init__(self, client: httpx.Client, path: str) -> None:
        self.client = client
        self.path = path
        self.stop = threading.Event()
        self._queue: Queue[dict[str, Any]] = Queue(maxsize=256)
        self._thread: threading.Thread | None = None
        self._pending: list[dict[str, Any]] = []
        self._error: str | None = None
        self.connected = threading.Event()

    def _read(self, after: int) -> None:
        try:
            with self.client.stream(
                "GET", self.path, params={"after": str(after)}, timeout=httpx.Timeout(25, connect=3)
            ) as res:
                if res.status_code == 410:
                    self._error = "AGENT_CURSOR_EXPIRED"
                    return
                res.raise_for_status()
                if not res.headers.get("content-type", "").startswith("text/event-stream"):
                    self._error = "AGENT_INVALID_STREAM"
                    return
                self.connected.set()
                data: list[str] = []
                for line in res.iter_lines():
                    if self.stop.is_set():
                        return
                    if line.startswith("event:") and line[6:].strip() == "error":
                        self._error = "AGENT_CURSOR_EXPIRED"
                        return
                    if line.startswith("data:"):
                        data.append(line[5:].lstrip())
                    if line or not data:
                        continue
                    item = json.loads("\n".join(data))
                    data.clear()
                    index = cursor(item["cursor"])
                    if index <= after or not isinstance(item.get("kind"), str):
                        self._error = "AGENT_STREAM_ORDER_INVALID"
                        return
                    while not self.stop.is_set():
                        try:
                            self._queue.put(item, timeout=0.5)
                            break
                        except Full:
                            continue
                    after = index
        except (httpx.HTTPError, ValueError, KeyError, TypeError, RuntimeError):
            self._error = "AGENT_STREAM_FAILED"
        finally:
            self.connected.clear()
            self._error = self._error or "AGENT_STREAM_CLOSED"

    def batch(self, after: int) -> list[dict[str, Any]]:
        # Keep an uncommitted batch for replay if hydration, SQLite or EFM failed.
        if self._pending and cursor(self._pending[-1]["cursor"]) <= after:
            self._pending.clear()
        if self._pending:
            return self._pending
        if self._thread is not None and not self._thread.is_alive() and self._queue.empty():
            self._thread = None
            raise RuntimeError(self._error or "AGENT_STREAM_FAILED")
        if self._thread is None:
            self._error = None
            self._thread = threading.Thread(target=self._read, args=(after,), daemon=True)
            self._thread.start()
        for _ in range(50):
            try:
                self._pending.append(self._queue.get(timeout=0 if self._pending else 0.1))
            except Empty:
                break
        if not self._pending and not self.connected.is_set():
            raise RuntimeError(self._error or "AGENT_STREAM_CONNECTING")
        return self._pending
