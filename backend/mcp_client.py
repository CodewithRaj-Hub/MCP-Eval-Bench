"""MCP client sessions (Streamable HTTP and SSE) using the official MCP SDK.

Probe reads tools, resources and prompts only. It never calls a tool.
"""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any

# Loopback servers must not go through a user HTTP proxy.
for _var in ("NO_PROXY", "no_proxy"):
    parts = [p for p in os.environ.get(_var, "").split(",") if p.strip()]
    for host in ("127.0.0.1", "localhost", "::1"):
        if host not in parts:
            parts.append(host)
    os.environ[_var] = ",".join(parts)


class MCPError(Exception):
    pass


async def _open_session_streams(stack: Any, url: str, transport: str, headers: dict | None):
    """Enter the transport context on `stack` and return (read, write)."""
    headers = headers or {}
    if transport == "sse":
        from mcp.client.sse import sse_client

        streams = await stack.enter_async_context(sse_client(url, headers=headers or None))
        return streams[0], streams[1]
    import mcp.client.streamable_http as sh

    fn = getattr(sh, "streamable_http_client", None) or getattr(sh, "streamablehttp_client", None)
    if fn is None:
        raise MCPError("This MCP SDK build has no Streamable HTTP client.")
    params = __import__("inspect").signature(fn).parameters
    if "http_client" in params:
        client = await stack.enter_async_context(sh.create_mcp_http_client(headers=headers or None))
        streams = await stack.enter_async_context(fn(url, http_client=client))
    else:
        streams = await stack.enter_async_context(fn(url, headers=headers or None))
    return streams[0], streams[1]


class MCPSession:
    """One live MCP session. Use as `async with MCPSession(...) as s:`."""

    def __init__(self, url: str, transport: str = "http", headers: dict | None = None, timeout: float = 30.0):
        self.url = url
        self.transport = "sse" if transport == "sse" else "http"
        self.headers = headers or None
        self.timeout = timeout
        self._stack: Any = None
        self._session: Any = None
        self.init_ms = 0

    async def __aenter__(self) -> "MCPSession":
        from contextlib import AsyncExitStack

        from mcp import ClientSession

        stack = AsyncExitStack()
        try:
            read, write = await _open_session_streams(stack, self.url, self.transport, self.headers)
            session = await stack.enter_async_context(ClientSession(read, write))
            started = time.perf_counter()
            await asyncio.wait_for(session.initialize(), timeout=self.timeout)
            self.init_ms = round((time.perf_counter() - started) * 1000)
        except Exception as exc:
            await stack.aclose()
            raise MCPError(f"Could not connect to {self.url}: {type(exc).__name__}: {exc}") from exc
        self._stack = stack
        self._session = session
        return self

    async def __aexit__(self, *exc) -> None:
        if self._stack is not None:
            try:
                await self._stack.aclose()
            except Exception:
                pass
            self._stack = None
            self._session = None

    @property
    def session(self):
        if self._session is None:
            raise MCPError("Session is not open.")
        return self._session

    async def list_tools(self) -> list[Any]:
        result = await asyncio.wait_for(self.session.list_tools(), timeout=self.timeout)
        return list(getattr(result, "tools", None) or [])

    async def list_resources(self) -> list[Any]:
        try:
            result = await asyncio.wait_for(self.session.list_resources(), timeout=self.timeout)
            return list(getattr(result, "resources", None) or [])
        except Exception:
            return []

    async def list_prompts(self) -> list[Any]:
        try:
            result = await asyncio.wait_for(self.session.list_prompts(), timeout=self.timeout)
            return list(getattr(result, "prompts", None) or [])
        except Exception:
            return []

    async def call_tool(self, name: str, args: dict) -> Any:
        return await asyncio.wait_for(self.session.call_tool(name, args), timeout=self.timeout)


def _dump(obj: Any) -> dict:
    if obj is None:
        return {}
    if isinstance(obj, dict):
        return obj
    if hasattr(obj, "model_dump"):
        try:
            return obj.model_dump(mode="json", exclude_none=True)
        except TypeError:
            return obj.model_dump(exclude_none=True)
    try:
        import json

        return json.loads(json.dumps(obj, default=str))
    except Exception:
        return {"value": str(obj)}


ANNOTATION_KEYS = {
    "read_only_hint": "readOnlyHint",
    "destructive_hint": "destructiveHint",
    "idempotent_hint": "idempotentHint",
    "open_world_hint": "openWorldHint",
}


def normalize_tool(tool: dict) -> dict:
    """Make MCP SDK snake_case tool fields match the MCP spec camelCase names."""
    if not isinstance(tool, dict):
        return tool
    if "input_schema" in tool and "inputSchema" not in tool:
        tool["inputSchema"] = tool.pop("input_schema")
    if "output_schema" in tool and "outputSchema" not in tool:
        tool["outputSchema"] = tool.pop("output_schema")
    ann = tool.get("annotations")
    if isinstance(ann, dict):
        for old, new in ANNOTATION_KEYS.items():
            if old in ann and new not in ann:
                ann[new] = ann.pop(old)
    return tool


def normalize_resource(res: dict) -> dict:
    if isinstance(res, dict):
        if "mime_type" in res and "mimeType" not in res:
            res["mimeType"] = res.pop("mime_type")
        if "size" in res and not isinstance(res["size"], int):
            try:
                res["size"] = int(res["size"])
            except Exception:
                pass
        for old, new in ANNOTATION_KEYS.items():
            if old in res and new not in res:
                res[new] = res.pop(old)
    return res


def normalize_probe(probe: dict) -> dict:
    """Fix stored and fresh probes that use snake_case SDK field names."""
    if not isinstance(probe, dict):
        return probe
    for t in probe.get("tools") or []:
        normalize_tool(t)
    for r in probe.get("resources") or []:
        normalize_resource(r)
    return probe


def token_count(value: Any) -> int:
    try:
        import tiktoken

        enc = tiktoken.get_encoding("cl100k_base")
        text = value if isinstance(value, str) else __import__("json").dumps(value, ensure_ascii=False)
        return len(enc.encode(text))
    except Exception:
        text = value if isinstance(value, str) else str(value)
        return max(1, len(text) // 4)


async def probe(url: str, transport: str = "http", headers: dict | None = None, timeout: float = 30.0) -> dict:
    """Connect and list primitives. Does not call any tool."""
    started = time.perf_counter()
    async with MCPSession(url, transport, headers, timeout) as s:
        t0 = time.perf_counter()
        tools_raw = await s.list_tools()
        list_ms = round((time.perf_counter() - t0) * 1000)
        t1 = time.perf_counter()
        resources_raw = await s.list_resources()
        res_ms = round((time.perf_counter() - t1) * 1000)
        prompts_raw = await s.list_prompts()
        init = getattr(s.session, "server_info", None)
        server_info = {
            "name": getattr(init, "name", None) if init else None,
            "version": getattr(init, "version", None) if init else None,
        }
        tools = [normalize_tool(_dump(t)) for t in tools_raw]
        resources = [normalize_resource(_dump(r)) for r in resources_raw]
        prompts = [_dump(p) for p in prompts_raw]
    total_ms = round((time.perf_counter() - started) * 1000)
    valid = sum(1 for t in tools if isinstance(t.get("inputSchema"), dict))
    return {
        "ok": True,
        "url": url,
        "transport": "sse" if transport == "sse" else "http",
        "serverInfo": server_info,
        "tools": tools,
        "resources": resources,
        "prompts": prompts,
        "toolCount": len(tools),
        "resourceCount": len(resources),
        "promptCount": len(prompts),
        "validSchemas": valid,
        "schemaTokens": token_count(tools),
        "timings": {"initMs": s.init_ms, "listMs": list_ms, "resourcesMs": res_ms, "totalMs": total_ms},
        "probedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
