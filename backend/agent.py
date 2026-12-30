"""Generic MCP agent loop: real model + real MCP tools, single and multi-turn.

No server-specific logic. Any MCP tool list is converted to OpenAI tool schemas.
"""
from __future__ import annotations

import json
import time
from typing import Any, Awaitable, Callable

from . import config, models

SYSTEM_PROMPT = (
    "You are a helpful assistant. You can use the tools of the connected MCP server. "
    "Use a tool when it helps you answer accurately. If a tool fails, read the error and "
    "try a corrected call when that makes sense. When you have enough information, give a "
    "short, accurate final answer. Do not invent data that a tool did not return."
)

EventFn = Callable[[dict], Awaitable[None]] | Callable[[dict], None]


async def _emit(on_event: EventFn | None, event: dict) -> None:
    if not on_event:
        return
    res = on_event(event)
    if hasattr(res, "__await__"):
        await res  # type: ignore[misc]


def _get(obj: Any, camel: str, snake: str, default: Any = None) -> Any:
    """Read a field from MCP SDK v2 (snake_case) or spec (camelCase) objects."""
    val = getattr(obj, snake, None)
    if val is None:
        val = getattr(obj, camel, default)
    return val


def tool_to_openai(tool: dict) -> dict:
    schema = tool.get("inputSchema") or tool.get("input_schema") or {"type": "object", "properties": {}}
    params = dict(schema) if isinstance(schema, dict) else {"type": "object", "properties": {}}
    params.setdefault("type", "object")
    params.setdefault("properties", {})
    exposed = tool.get("_exposed") or tool["name"]
    fn: dict[str, Any] = {"name": exposed, "parameters": params}
    desc = tool.get("description") or ""
    if tool.get("_multi") and tool.get("_serverName"):
        desc = f"(Server: {tool['_serverName']}) {desc}".strip()
    if desc:
        fn["description"] = desc
    return {"type": "function", "function": fn}


def _result_text(result: Any) -> str:
    """Turn a CallToolResult into text for the model."""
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
    structured = _get(result, "structuredContent", "structured_content")
    if structured is not None:
        try:
            parts.append(json.dumps(structured))
        except Exception:
            pass
    if not parts and _result_flagged_error(result):
        parts.append("Tool returned an error with no text.")
    return "\n".join(parts)


def _result_flagged_error(result: Any) -> bool:
    return bool(_get(result, "isError", "is_error", False))


async def _one_user_turn(
    session: Any,
    host_profile: dict,
    messages: list[dict],
    tools_schema: list[dict],
    catalog: dict[str, dict],
    limits: dict,
    usage: dict,
    state: dict,
    on_event: EventFn | None,
    turn_index: int,
) -> tuple[str, list[dict]]:
    """Run model turns until a final text answer. Returns (answer, calls this turn)."""
    calls_this_turn: list[dict] = []
    answer = ""
    for step in range(limits["maxModelTurns"]):
        message, u = models.chat(host_profile, messages, tools=tools_schema or None)
        usage["prompt_tokens"] += u.get("prompt_tokens", 0)
        usage["completion_tokens"] += u.get("completion_tokens", 0)
        usage["total_tokens"] += u.get("total_tokens", 0)
        tool_calls = getattr(message, "tool_calls", None) or []
        assistant_text = getattr(message, "content", None) or ""
        entry: dict[str, Any] = {"role": "assistant", "content": assistant_text}
        if tool_calls:
            entry["tool_calls"] = [
                {
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.function.name, "arguments": tc.function.arguments or "{}"},
                }
                for tc in tool_calls
            ]
        messages.append(entry)
        await _emit(on_event, {"type": "model_turn", "turn": turn_index, "step": step, "text": assistant_text, "toolCalls": [tc.function.name for tc in tool_calls]})
        if not tool_calls:
            answer = assistant_text or answer
            break
        for tc in tool_calls:
            name = tc.function.name
            raw_args = tc.function.arguments or "{}"
            try:
                args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
            except Exception:
                args = {}
            started = time.perf_counter()
            ok = True
            error = None
            result = None
            meta = catalog.get(name) or {}
            orig_name = meta.get("name") or name
            server_id = meta.get("_serverId")
            server_name = meta.get("_serverName") or ""
            if state["toolCalls"] >= limits["maxToolCalls"]:
                ok = False
                error = "Tool call limit reached."
                text = error
            elif name not in catalog:
                ok = False
                error = f"Tool '{name}' is not available in this suite."
                text = error
            else:
                try:
                    result = await session.call_tool(name, args)
                    text = _result_text(result)
                    if _result_flagged_error(result):
                        ok = False
                        error = text[:400] or "Tool returned an error."
                except Exception as exc:  # tool failure is data, not a crash
                    ok = False
                    error = f"{type(exc).__name__}: {exc}"
                    text = error
            ms = round((time.perf_counter() - started) * 1000)
            state["toolCalls"] += 1
            call = {
                "name": orig_name, "exposed": name, "args": args, "ok": ok, "error": error,
                "serverId": server_id, "serverName": server_name,
                "latency_ms": ms, "result_text": text[:4000], "result_obj": result,
                "turn": turn_index,
            }
            calls_this_turn.append(call)
            state["allCalls"].append(call)
            messages.append({"role": "tool", "tool_call_id": tc.id, "content": text[:6000]})
            await _emit(on_event, {"type": "mcp_call", "turn": turn_index, "name": orig_name, "exposed": name, "server": server_name, "serverId": server_id, "args": args, "ok": ok, "ms": ms, "result": text[:600]})
        if answer:
            break
    else:
        answer = answer or "The model reached the turn limit before a final answer."
    return answer, calls_this_turn


async def run_case(
    session: Any,
    host_profile: dict,
    tools: list[dict],
    case: dict,
    on_event: EventFn | None = None,
    server_names: list[str] | None = None,
) -> dict:
    """Run one case on an open MCP session (or a fleet router). Returns trace, calls, usage."""
    limits = config.limits()
    tools_schema = [tool_to_openai(t) for t in tools]
    catalog = {(t.get("_exposed") or t["name"]): t for t in tools}
    system = SYSTEM_PROMPT
    if server_names and len(server_names) > 1:
        system += (
            " You are connected to several MCP servers together: " + ", ".join(server_names) +
            ". Tool names start with the server name (ServerName__tool). Pick the right server for each step."
            " When the user asks about all connected servers, call at least one tool from each server"
            " before you answer. Do not stop after tools from one server."
        )
    messages: list[dict] = [{"role": "system", "content": system}]
    usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    state: dict[str, Any] = {"toolCalls": 0, "allCalls": []}
    started = time.perf_counter()
    kind = case.get("kind", "single")

    if kind == "multi":
        turns_in = [t for t in (case.get("turns") or []) if str(t).strip()]
        if not turns_in and case.get("prompt"):
            turns_in = [case["prompt"]]
        assistant_turns: list[dict] = []
        for idx, user_text in enumerate(turns_in):
            messages.append({"role": "user", "content": user_text})
            await _emit(on_event, {"type": "user_turn", "turn": idx, "text": user_text})
            answer, calls = await _one_user_turn(
                session, host_profile, messages, tools_schema, catalog,
                limits, usage, state, on_event, idx,
            )
            assistant_turns.append({"text": answer, "calls": calls})
        final_output = assistant_turns[-1]["text"] if assistant_turns else ""
        return {
            "kind": "multi",
            "turns": [
                {"user": u, "assistant": assistant_turns[i]["text"] if i < len(assistant_turns) else "", "calls": assistant_turns[i]["calls"] if i < len(assistant_turns) else []}
                for i, u in enumerate(turns_in)
            ],
            "final_output": final_output,
            "calls": state["allCalls"],
            "usage": usage,
            "duration_ms": round((time.perf_counter() - started) * 1000),
            "tool_call_limit_hit": state["toolCalls"] >= limits["maxToolCalls"],
        }

    user_text = case.get("prompt") or ""
    messages.append({"role": "user", "content": user_text})
    await _emit(on_event, {"type": "user_turn", "turn": 0, "text": user_text})
    answer, calls = await _one_user_turn(
        session, host_profile, messages, tools_schema, catalog,
        limits, usage, state, on_event, 0,
    )
    return {
        "kind": "single",
        "turns": [{"user": user_text, "assistant": answer, "calls": calls}],
        "final_output": answer,
        "calls": state["allCalls"],
        "usage": usage,
        "duration_ms": round((time.perf_counter() - started) * 1000),
        "tool_call_limit_hit": state["toolCalls"] >= limits["maxToolCalls"],
    }
