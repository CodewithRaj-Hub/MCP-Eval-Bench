"""Evaluation suites and cases. Starts empty. Draft cases wait for human review."""
from __future__ import annotations

import json
import time
import uuid

from . import config, models, storage, targets


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _new_id(prefix: str) -> str:
    return prefix + "-" + uuid.uuid4().hex[:6]


def list_suites(target_id: str | None = None) -> list[dict]:
    return storage.list_suites(target_id)


def get_suite(sid: str) -> dict | None:
    return storage.get_suite(sid)


def _active_target(target_id: str) -> dict:
    target = targets.get_target(target_id)
    if not target:
        raise ValueError("Target not found.")
    if target.get("status") != "active":
        raise ValueError("Target is not active. Connect it again first.")
    return target


def create_suite(target_id: str = "", name: str = "", scope: str = "server", target_ids: list[str] | None = None) -> dict:
    """Create a server suite (one target) or the fleet suite (all active servers).

    A fleet suite stores its current active server ids in `targetIds` and uses the
    first active target as the FK anchor. The fleet suite is unique: asking again
    returns the same suite and refreshes its server list.
    """
    if scope == "fleet":
        active = [t for t in storage.list_targets() if t.get("status") == "active"]
        if not active:
            raise ValueError("Connect at least one MCP server first.")
        ids = [t["id"] for t in active]
        for existing in storage.list_suites():
            if existing.get("scope") == "fleet":
                storage.update_suite_targets(existing["id"], ids)
                return storage.get_suite(existing["id"]) or existing
        suite = {
            "id": _new_id("s"),
            "targetId": ids[0],
            "targetIds": ids,
            "scope": "fleet",
            "name": (name or "").strip() or "Fleet suite",
            "createdAt": _now(),
            "cases": [],
        }
        storage.add_suite(suite)
        return storage.get_suite(suite["id"]) or suite
    ids = [str(x) for x in (target_ids or []) if str(x).strip()] or ([target_id] if target_id else [])
    if not ids:
        raise ValueError("Pick an MCP server for this suite.")
    for tid in ids:
        _active_target(tid)
    suite = {
        "id": _new_id("s"),
        "targetId": ids[0],
        "targetIds": ids,
        "scope": "server",
        "name": (name or "").strip() or "New suite",
        "createdAt": _now(),
        "cases": [],
    }
    storage.add_suite(suite)
    return storage.get_suite(suite["id"]) or suite


def update_suite(sid: str, patch: dict) -> dict:
    suite = storage.get_suite(sid)
    if not suite:
        raise KeyError("Suite not found.")
    if "name" in patch and str(patch["name"]).strip():
        storage.update_suite_name(sid, str(patch["name"]).strip())
    return storage.get_suite(sid) or suite


def delete_suite(sid: str) -> None:
    storage.delete_suite(sid)


def _clean_case(data: dict, status: str = "draft") -> dict:
    kind = "multi" if data.get("kind") == "multi" else "single"
    turns = [str(t).strip() for t in (data.get("turns") or []) if str(t).strip()]
    prompt = str(data.get("prompt") or "").strip()
    if kind == "multi" and not turns and prompt:
        turns = [prompt]
    if kind == "single" and not prompt and turns:
        prompt = turns[0]
    expected_tools = data.get("expected_tools") or []
    if isinstance(expected_tools, str):
        expected_tools = [t.strip() for t in expected_tools.split(",") if t.strip()]
    return {
        "id": data.get("id") or _new_id("c"),
        "title": str(data.get("title") or prompt or "Untitled case").strip()[:120],
        "kind": kind,
        "prompt": prompt,
        "turns": turns,
        "expected_output": str(data.get("expected_output") or "").strip(),
        "expected_tools": list(dict.fromkeys(str(t).strip() for t in expected_tools if str(t).strip())),
        "status": status,
        "generatedBy": data.get("generatedBy") or "",
        "createdAt": data.get("createdAt") or _now(),
    }


def add_case(sid: str, data: dict, status: str = "draft") -> dict:
    case = _clean_case(data, status)
    if not case["prompt"] and not case["turns"]:
        raise ValueError("A case needs a prompt.")
    if not storage.add_case(sid, case):
        raise KeyError("Suite not found.")
    return case


def update_case(sid: str, cid: str, patch: dict) -> dict:
    suite = storage.get_suite(sid)
    old = next((c for c in (suite or {}).get("cases", []) if c["id"] == cid), None)
    if not old:
        raise KeyError("Case not found.")
    merged = dict(old)
    for key in ("title", "kind", "prompt", "turns", "expected_output", "expected_tools", "status", "generatedBy"):
        if key in patch:
            merged[key] = patch[key]
    updated = _clean_case(merged, patch.get("status") or old.get("status", "draft"))
    for key in ("lastScore", "lastVerdict", "lastRunId"):
        if key in old:
            updated[key] = old[key]
    storage.update_case(sid, updated)
    return updated


def delete_case(sid: str, cid: str) -> None:
    storage.delete_case(sid, cid)


def store_case_result(sid: str | None, cid: str, result: dict) -> None:
    storage.set_case_result(sid, cid, result.get("score"), result.get("verdict"), result.get("runId"))


def _tool_digest(tools: list[dict], limit: int = 14000) -> str:
    lines: list[str] = []
    for t in tools:
        schema = t.get("inputSchema") or {}
        props = schema.get("properties") or {}
        params = ", ".join(
            f"{k}{'*' if k in (schema.get('required') or []) else ''}"
            for k in props
        )
        desc = (t.get("description") or "").strip().replace("\n", " ")[:300]
        lines.append(f"- {t['name']}({params}): {desc}")
    text = "\n".join(lines)
    return text[:limit]


def _slug(name: str) -> str:
    import re

    s = re.sub(r"[^A-Za-z0-9_-]", "_", (name or "server").strip())[:24].strip("_") or "server"
    return s


def suite_targets(suite: dict) -> list[dict]:
    """Resolve the active MCP servers a suite covers. Fleet = all active servers now."""
    if suite.get("scope") == "fleet":
        rows = [t for t in storage.list_targets() if t.get("status") == "active"]
        if not rows:
            raise ValueError("No active MCP servers. Connect a server first.")
        ids = [t["id"] for t in rows]
        if ids != (suite.get("targetIds") or []):
            storage.update_suite_targets(suite["id"], ids)
            suite["targetIds"] = ids
            suite["targetId"] = ids[0]
        return rows
    ids = suite.get("targetIds") or ([suite.get("targetId")] if suite.get("targetId") else [])
    return [_active_target(tid) for tid in ids if tid]


def _generate(targets: list[dict], profile_id: str | None, model_override: str | None, count: int, suite_id: str | None) -> tuple[list[dict], dict]:
    multi = len(targets) > 1
    blocks: list[str] = []
    tool_names: list[str] = []
    for t in targets:
        tools = (t.get("probe") or {}).get("tools") or []
        if not tools:
            if multi:
                continue
            raise ValueError("This target has no tools. Probe the server first.")
        slug = _slug(t.get("name") or "server")
        blocks.append(f"Server: {t.get('name')}\nTools (name(parameters): description):\n{_tool_digest(tools)}")
        tool_names.extend([f"{slug}__{x['name']}" if multi else x["name"] for x in tools])
    if not blocks:
        raise ValueError("These servers have no tools. Probe them first.")
    count = min(8, max(1, int(count or 5)))
    env = config.read_env()
    roles = config.role_defaults(env)
    pid = profile_id or roles["generator"]["profile"]
    profile = config.resolve_profile(pid, model_override or roles["generator"].get("model") or None, env)
    if multi:
        prompt = f"""You write evaluation test cases for a fleet of MCP servers used together.

{chr(10).join(blocks)}

The assistant can call tools from all servers in one task. Tool call names are ServerName__tool.
Write {count} test cases that a real user of this fleet could ask. Use only these tools: {", ".join(tool_names)}.
Include at least 2 cases when possible that need tools from different servers in the same task (for example, read from one server, then act on another server).
Make a mix: at least {max(1, count - 2)} single-turn cases and 1 multi-turn case when it makes sense.
A single-turn case is one user message. A multi-turn case has 2 or 3 user messages (turns) that build on each other.
Use realistic sample data values that fit the tool parameters. Do not use placeholder text like <id>.
Set expected_tools to the ServerName__tool names that a good assistant should call. Set expected_output to one sentence that describes a correct answer.

Return ONLY a JSON array. Each item must have these keys:
- "title": short label
- "kind": "single" or "multi"
- "prompt": the user message (for single)
- "turns": array of user messages (for multi; empty for single)
- "expected_output": one sentence
- "expected_tools": array of tool names
"""
    else:
        prompt = f"""You write evaluation test cases for an MCP server.

{chr(10).join(blocks)}

Write {count} test cases that a real user of this server could ask. Use only these tools: {", ".join(tool_names)}.
Make a mix: at least {max(1, count - 1)} single-turn cases and 1 multi-turn case when it makes sense.
A single-turn case is one user message. A multi-turn case has 2 or 3 user messages (turns) that build on each other.
Use realistic sample data values that fit the tool parameters. Do not use placeholder text like <id>.
Set expected_tools to the tool names that a good assistant should call. Set expected_output to one sentence that describes a correct answer.

Return ONLY a JSON array. Each item must have these keys:
- "title": short label
- "kind": "single" or "multi"
- "prompt": the user message (for single)
- "turns": array of user messages (for multi; empty for single)
- "expected_output": one sentence
- "expected_tools": array of tool names
"""
    data = None
    last_error: Exception | None = None
    for attempt in range(2):
        ask = prompt if attempt == 0 else (prompt + "\n\nReturn only a valid JSON array. No prose, no markdown.")
        message, _ = models.chat(profile, [
            {"role": "system", "content": "You return strict JSON only. No prose."},
            {"role": "user", "content": ask},
        ])
        text = getattr(message, "content", "") or ""
        try:
            parsed = models.json_from_text(text)
        except Exception as exc:
            last_error = exc
            continue
        if isinstance(parsed, dict):
            parsed = parsed.get("cases") or parsed.get("items") or parsed.get("data") or []
        if isinstance(parsed, list) and any(isinstance(x, dict) for x in parsed):
            data = parsed
            break
        last_error = ValueError("The generator model did not return a list of cases.")
    if data is None:
        raise ValueError(f"Could not generate cases: {last_error or 'the model returned no valid cases.'}")
    generated_by = f"{profile['label']} · {profile['model']}"
    suite = get_suite(suite_id) if suite_id else None
    if not suite:
        if multi:
            suite = create_suite(scope="fleet")
        else:
            suite = create_suite(targets[0]["id"], f"{targets[0].get('name', 'Server')} suite")
    out: list[dict] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        raw = dict(item)
        raw["generatedBy"] = generated_by
        try:
            case = add_case(suite["id"], raw, "draft")
            out.append(case)
        except Exception:
            continue
    if not out:
        raise ValueError("No valid cases in the generator output.")
    return out, suite


def generate_cases(target_id: str, profile_id: str | None = None, model_override: str | None = None, count: int = 5, suite_id: str | None = None) -> list[dict]:
    target = _active_target(target_id)
    out, _ = _generate([target], profile_id, model_override, count, suite_id)
    return out


def generate_for_suite(sid: str, profile_id: str | None = None, model_override: str | None = None, count: int = 5) -> dict:
    suite = get_suite(sid)
    if not suite:
        raise KeyError("Suite not found.")
    targets = suite_targets(suite)
    drafts, suite = _generate(targets, profile_id, model_override, count, suite_id=sid)
    return {"drafts": drafts, "suite": get_suite(sid) or suite}
