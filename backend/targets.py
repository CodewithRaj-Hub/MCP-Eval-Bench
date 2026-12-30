"""Target registry: MCP servers saved by Name + URL. Starts empty.

Remove marks a target inactive; it stays in the database with its suites and
runs. Adding the same URL again reactivates that target and its evals return.
"""
from __future__ import annotations

import time
import uuid

from . import mcp_client, storage


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def list_targets() -> list[dict]:
    return storage.list_targets()


def get_target(tid: str) -> dict | None:
    t = storage.get_target(tid)
    if t:
        mcp_client.normalize_probe(t.get("probe") or {})
    return t


def _public(t: dict) -> dict:
    t = dict(t)
    mcp_client.normalize_probe(t.get("probe") or {})
    if t.get("headers"):
        t["headerCount"] = len(t["headers"])
        t["headers"] = {}
    return t


def public_list() -> list[dict]:
    return [_public(t) for t in storage.list_targets()]


async def add_target(name: str, url: str, transport: str = "http", headers: dict | None = None) -> dict:
    name = (name or "").strip()
    url = (url or "").strip()
    if not url:
        raise ValueError("Enter the MCP server URL.")
    if not (url.startswith("http://") or url.startswith("https://")):
        raise ValueError("The URL must start with http:// or https://.")
    transport = "sse" if transport == "sse" else "http"
    result = await probe_target(url, transport, headers)
    now = _now()
    server_name = (result.get("serverInfo", {}) or {}).get("name")
    existing = storage.find_target_by_url(url)
    if existing:
        was_inactive = existing.get("status") != "active"
        target = dict(existing)
        target.update({
            "name": name or existing.get("name") or server_name or url,
            "url": url,
            "transport": transport,
            "headers": headers or {},
            "probe": result,
            "status": "active",
            "updatedAt": now,
            "removedAt": None,
        })
        storage.save_target(target)
        out = _public(target)
        out["restored"] = was_inactive
        if was_inactive:
            out["suiteCount"] = len(storage.list_suites(existing["id"]))
            out["runCount"] = len(storage.list_runs(existing["id"]))
        return out
    target = {
        "id": "t-" + uuid.uuid4().hex[:8],
        "name": name or server_name or url,
        "url": url,
        "transport": transport,
        "headers": headers or {},
        "status": "active",
        "createdAt": now,
        "updatedAt": now,
        "removedAt": None,
        "probe": result,
    }
    storage.save_target(target)
    out = _public(target)
    out["restored"] = False
    return out


async def probe_target(url: str, transport: str = "http", headers: dict | None = None) -> dict:
    try:
        return await mcp_client.probe(url, transport, headers)
    except Exception as exc:
        return {"ok": False, "url": url, "transport": transport, "error": str(exc)}


async def reprobe(tid: str) -> dict:
    t = get_target(tid)
    if not t:
        raise KeyError("Target not found.")
    result = await probe_target(t["url"], t.get("transport", "http"), t.get("headers"))
    t["probe"] = result
    t["updatedAt"] = _now()
    storage.save_target(t)
    return _public(get_target(tid))


def _result_text(result) -> str:
    parts: list[str] = []
    for item in getattr(result, "content", None) or []:
        text = getattr(item, "text", None)
        if text is not None:
            parts.append(str(text))
            continue
        try:
            parts.append(item.model_dump_json())
        except Exception:
            parts.append(str(item))
    structured = _result_field(result, "structuredContent", "structured_content")
    if structured is not None:
        try:
            import json

            parts.append(json.dumps(structured, ensure_ascii=False))
        except Exception:
            pass
    if not parts and _result_field(result, "isError", "is_error", False):
        parts.append("Tool returned an error with no text.")
    return "\n".join(parts)


def _result_field(result, camel: str, snake: str, default=None):
    val = getattr(result, snake, None)
    if val is None:
        val = getattr(result, camel, default)
    return val


async def call_tool(tid: str, name: str, args: dict | None = None) -> dict:
    """Call one tool on a connected target. Used by the cockpit tool tester."""
    import time as _time

    name = (name or "").strip()
    if not name:
        raise ValueError("Pick a tool first.")
    target = get_target(tid)
    if not target:
        raise KeyError("Target not found.")
    if target.get("status") != "active":
        raise ValueError("Target is not active. Connect it again first.")
    probe = target.get("probe") or {}
    if not probe.get("ok"):
        raise ValueError("Target is not connected. Probe it again.")
    names = {t.get("name") for t in (probe.get("tools") or [])}
    if name not in names:
        raise ValueError(f"Tool '{name}' is not on this server.")
    args = args if isinstance(args, dict) else {}
    started = _time.perf_counter()
    try:
        async with mcp_client.MCPSession(
            target["url"], target.get("transport", "http"), target.get("headers") or None, timeout=60.0
        ) as session:
            result = await session.call_tool(name, args)
    except Exception as exc:
        raise ValueError(f"Tool call failed: {type(exc).__name__}: {exc}") from exc
    ms = round((_time.perf_counter() - started) * 1000)
    is_error = bool(_result_field(result, "isError", "is_error", False))
    return {
        "ok": not is_error,
        "tool": name,
        "args": args,
        "ms": ms,
        "isError": is_error,
        "text": _result_text(result)[:20000],
        "structured": mcp_client._dump(_result_field(result, "structuredContent", "structured_content")) or None,
        "raw": mcp_client._dump(result),
        "calledAt": _now(),
    }


def remove_target(tid: str) -> None:
    """Mark a target inactive. Its suites, cases and runs stay in the database."""
    storage.deactivate_target(tid)
