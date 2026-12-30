"""Evaluation run jobs: connect, run each case, judge with DeepEval, save report."""
from __future__ import annotations

import asyncio
import re
import time
import traceback
import uuid
from contextlib import AsyncExitStack

from . import agent, config, evals, mcp_client, storage, suites, targets

_RUNS: dict[str, dict] = {}


class _FleetRouter:
    """Route an exposed tool name (Server__tool) to the right MCP session."""

    def __init__(self, routes: dict):
        self.routes = routes

    async def call_tool(self, exposed: str, args: dict):
        session, original = self.routes[exposed]
        return await session.call_tool(original, args or {})


def _slug(name: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_-]", "_", (name or "server").strip())[:24].strip("_") or "server"
    return s


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    vals = sorted(values)
    k = max(0, min(len(vals) - 1, int(round((p / 100.0) * (len(vals) - 1)))))
    return round(vals[k], 1)


def _health(calls: list[dict], probe: dict, multi: bool = False) -> dict:
    latencies = [c.get("latency_ms") or 0 for c in calls]
    ok = sum(1 for c in calls if c.get("ok"))
    per_tool: dict[str, list[float]] = {}
    errors: list[dict] = []
    for c in calls:
        label = f"{c.get('serverName') or ''}".strip()
        key = f"{label} · {c['name']}" if (multi and label) else c["name"]
        per_tool.setdefault(key, []).append(c.get("latency_ms") or 0)
        if not c.get("ok"):
            errors.append({
                "tool": key, "server": c.get("serverName"),
                "error": (c.get("error") or "")[:300],
            })
    return {
        "calls": len(calls),
        "ok": ok,
        "failed": len(calls) - ok,
        "p50Ms": _percentile(latencies, 50),
        "p95Ms": _percentile(latencies, 95),
        "perTool": [
            {"tool": name, "calls": len(v), "p50Ms": _percentile(v, 50), "p95Ms": _percentile(v, 95)}
            for name, v in sorted(per_tool.items())
        ],
        "errors": errors[:30],
        "probe": {
            "ok": probe.get("ok"),
            "initMs": (probe.get("timings") or {}).get("initMs"),
            "listMs": (probe.get("timings") or {}).get("listMs"),
            "tools": probe.get("toolCount"),
            "resources": probe.get("resourceCount"),
            "prompts": probe.get("promptCount"),
            "validSchemas": probe.get("validSchemas"),
            "schemaTokens": probe.get("schemaTokens"),
            "error": probe.get("error"),
        },
    }


def _aggregate(cases: list[dict], health: dict, threshold: float) -> dict:
    metric_names = ["MCPUseMetric", "MultiTurnMCPUseMetric", "MCPTaskCompletionMetric"]
    metrics = []
    for name in metric_names:
        rows = [m for c in cases for m in c.get("metrics", []) if m["metric"] == name and not m.get("error")]
        total = sum(1 for c in cases for m in c.get("metrics", []) if m["metric"] == name)
        if total:
            metrics.append({
                "metric": name,
                "avg": round(sum(r["score"] for r in rows) / len(rows), 4) if rows else 0.0,
                "passed": sum(1 for r in rows if r["success"]),
                "total": total,
            })
    scored = [c["score"] for c in cases if c.get("score") is not None]
    return {
        "overall": round(sum(scored) / len(scored), 4) if scored else 0.0,
        "metrics": metrics,
        "passedCases": sum(1 for c in cases if c.get("verdict") == "pass"),
        "failedCases": sum(1 for c in cases if c.get("verdict") != "pass"),
        "threshold": threshold,
    }


def create_run(payload: dict) -> dict:
    rid = "run-" + uuid.uuid4().hex[:8]
    env = config.read_env()
    limits = config.limits()
    roles = config.role_defaults(env)
    roles_in = payload.get("roles") or {}
    roles_out = {
        "host": {**roles["host"], **(roles_in.get("host") or {})},
        "judge": {**roles["judge"], **(roles_in.get("judge") or {})},
    }
    run = {
        "id": rid,
        "createdAt": _now(),
        "status": "queued",
        "cancelRequested": False,
        "events": [],
        "request": {
            "targetId": payload.get("targetId"),
            "targetIds": payload.get("targetIds"),
            "suiteId": payload.get("suiteId"),
            "caseIds": payload.get("caseIds"),
            "case": payload.get("case"),
            "roles": roles_out,
            "threshold": payload.get("threshold"),
        },
        "error": None,
    }
    _RUNS[rid] = run
    return run


def emit(run: dict, event: dict) -> None:
    event = {"at": time.strftime("%H:%M:%S", time.gmtime()), **event}
    run["events"].append(event)
    if len(run["events"]) > 500:
        run["events"] = run["events"][-400:]


def cancel_run(rid: str) -> dict:
    """Stop a queued or running evaluation. Completed cases are kept in a partial report."""
    live = _RUNS.get(rid)
    if not live:
        raise KeyError("Run not found.")
    if live.get("status") not in ("queued", "running"):
        return {"ok": False, "message": "The run already finished.", **_public_run(live)}
    if live.get("cancelRequested"):
        return {"ok": True, "message": "Stopping the run.", **_public_run(live)}
    live["cancelRequested"] = True
    emit(live, {"type": "stopping"})
    task = live.get("task")
    if task is not None and not task.done():
        task.cancel()
    return {"ok": True, "message": "Stopping the run.", **_public_run(live)}


async def execute_run(run: dict) -> None:
    req = run["request"]
    run["status"] = "running"
    try:
        env = config.read_env()
        limits = config.limits()
        threshold = req.get("threshold")
        threshold = limits["threshold"] if threshold is None else min(1.0, max(0.0, float(threshold)))
        host = config.resolve_profile(req["roles"]["host"]["profile"], req["roles"]["host"].get("model") or None, env)
        judge_profile = config.resolve_profile(req["roles"]["judge"]["profile"], req["roles"]["judge"].get("model") or None, env)
        judge = evals.judge_model(judge_profile)

        suite = suites.get_suite(req["suiteId"]) if req.get("suiteId") else None
        if req.get("case"):
            cases = [suites._clean_case(dict(req["case"]), "adhoc")]
            suite_name = "Ad-hoc prompt"
            req_ids = list(req.get("targetIds") or ([req.get("targetId")] if req.get("targetId") else []))
        else:
            if not suite:
                raise ValueError("Suite not found.")
            cases = [c for c in suite.get("cases", []) if c.get("status") == "ready"]
            if req.get("caseIds"):
                wanted = set(req["caseIds"])
                cases = [c for c in cases if c["id"] in wanted]
            suite_name = suite.get("name") or "Suite"
            req_ids = [t["id"] for t in suites.suite_targets(suite)]
        if not cases:
            raise ValueError("No reviewed cases to run. Accept at least one draft in the suite first.")
        for c in cases:
            c.setdefault("status", "ready")
        # Ad-hoc cases have no status key; clean case sets "draft" only if asked.
        cases = [c if c.get("status") == "ready" else {**c, "status": "ready"} for c in cases]

        target_rows: list[dict] = []
        for tid in dict.fromkeys([x for x in req_ids if x]):
            target = targets.get_target(tid)
            if not target:
                raise ValueError(f"MCP server not found: {tid}")
            if target.get("status") != "active":
                raise ValueError(f"{target.get('name')} is not active. Connect it again first.")
            if not (target.get("probe") or {}).get("ok"):
                raise ValueError(f"{target.get('name')} is not connected. Probe it again.")
            target_rows.append(target)
        if not target_rows:
            raise ValueError("Connect at least one MCP server first.")
        multi = len(target_rows) > 1
        used_slugs: set[str] = set()
        plan: list[tuple[dict, str]] = []
        for t in target_rows:
            base = _slug(t.get("name") or t["id"])
            slug = base
            n = 2
            while slug in used_slugs:
                slug = f"{base}_{n}"
                n += 1
            used_slugs.add(slug)
            plan.append((t, f"{slug}__" if multi else ""))

        probed_servers: list[object] = []
        for t, prefix in plan:
            p = t.get("probe") or {}
            probed_servers.append(evals._mcp_server(
                t["url"], t.get("transport", "http"), p.get("tools") or [],
                p.get("resources") or [], p.get("prompts") or [], p,
                server_name=t.get("name"), prefix=prefix,
            ))
        target_summaries = [
            {"id": t["id"], "name": t.get("name"), "url": t["url"], "transport": t.get("transport", "http")}
            for t, _ in plan
        ]
        target_names = [t.get("name") or t["id"] for t, _ in plan]
        run["meta"] = {
            "targetName": " + ".join(target_names),
            "targetUrl": target_summaries[0]["url"],
            "transport": target_summaries[0]["transport"],
            "targets": target_summaries,
            "scope": "fleet" if multi else "server",
            "suiteName": suite_name,
            "host": {"label": host["label"], "model": host["model"]},
            "judge": {"label": judge_profile["label"], "model": judge_profile["model"]},
        }
        emit(run, {"type": "run_start", "cases": len(cases), "target": " + ".join(target_names), "servers": target_names, "scope": "fleet" if multi else "server"})
        results: list[dict] = []
        all_calls: list[dict] = []
        total_usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
        started = time.perf_counter()
        cancelled = False
        for idx, case in enumerate(cases):
            if run.get("cancelRequested"):
                cancelled = True
                break
            emit(run, {"type": "case_started", "caseId": case["id"], "title": case["title"], "index": idx, "total": len(cases)})
            case_result: dict = {
                "id": case["id"], "title": case["title"], "kind": case["kind"],
                "prompt": case.get("prompt") or (case.get("turns") or [""])[0],
                "expected_output": case.get("expected_output") or "",
                "expected_tools": case.get("expected_tools") or [],
                "generatedBy": case.get("generatedBy") or "",
                "score": None, "verdict": "error", "metrics": [], "error": None,
            }
            try:
                async with AsyncExitStack() as stack:
                    sessions: dict[str, object] = {}
                    for t, _ in plan:
                        sessions[t["id"]] = await stack.enter_async_context(
                            mcp_client.MCPSession(t["url"], t.get("transport", "http"), t.get("headers"), timeout=limits["requestTimeout"])
                        )
                    routes: dict[str, tuple[object, str]] = {}
                    tool_dicts: list[dict] = []
                    for t, prefix in plan:
                        live = [mcp_client.normalize_tool(mcp_client._dump(x)) for x in await sessions[t["id"]].list_tools()]
                        for tool in live:
                            original = tool.get("name") or ""
                            exposed = f"{prefix}{original}"
                            tool_dicts.append({
                                **tool, "_exposed": exposed, "_serverId": t["id"],
                                "_serverName": t.get("name") or t["id"], "_multi": multi,
                            })
                            routes[exposed] = (sessions[t["id"]], original)
                    router = _FleetRouter(routes)
                    trace = await agent.run_case(
                        router, host, tool_dicts, case,
                        on_event=lambda ev: emit(run, {"type": ev.get("type"), "caseId": case["id"], **{k: v for k, v in ev.items() if k != "type"}}),
                        server_names=target_names,
                    )
                for c in trace.get("calls") or []:
                    all_calls.append({
                        "name": c["name"], "exposed": c.get("exposed"), "ok": c["ok"],
                        "serverId": c.get("serverId"), "serverName": c.get("serverName"),
                        "latency_ms": c["latency_ms"], "error": c.get("error"),
                    })
                for k in total_usage:
                    total_usage[k] += (trace.get("usage") or {}).get(k, 0)
                if run.get("cancelRequested"):
                    raise asyncio.CancelledError()
                emit(run, {"type": "judging", "caseId": case["id"], "title": case["title"]})
                metric_results = await evals.run_metrics(case, trace, probed_servers, judge, threshold)
                if run.get("cancelRequested"):
                    raise asyncio.CancelledError()
                for m in metric_results:
                    emit(run, {"type": "metric_result", "caseId": case["id"], "metric": m["metric"], "score": m["score"], "passed": m["success"], "error": m.get("error")})
                scored = [m for m in metric_results if not m.get("error")]
                score = round(sum(m["score"] for m in scored) / len(scored), 4) if scored else 0.0
                passed = bool(scored) and all(m["success"] for m in scored)
                case_result.update({
                    "score": score,
                    "verdict": "pass" if passed else "fail",
                    "metrics": metric_results,
                    "trace": _serialize_trace(trace),
                    "usage": trace.get("usage"),
                    "durationMs": trace.get("duration_ms"),
                })
            except asyncio.CancelledError:
                run["cancelRequested"] = True
                cancelled = True
                emit(run, {"type": "case_cancelled", "caseId": case["id"], "title": case["title"]})
                break
            except Exception as exc:
                case_result["error"] = f"{type(exc).__name__}: {exc}"
                emit(run, {"type": "case_error", "caseId": case["id"], "error": case_result["error"]})
            results.append(case_result)
            emit(run, {"type": "case_done", "caseId": case["id"], "title": case["title"], "score": case_result["score"], "verdict": case_result["verdict"]})
            try:
                suites.store_case_result(req.get("suiteId"), case["id"], {"score": case_result["score"], "verdict": case_result["verdict"], "runId": run["id"]})
            except Exception:
                pass

        agg_probe = {
            "ok": all((t.get("probe") or {}).get("ok") for t, _ in plan),
            "toolCount": sum(((t.get("probe") or {}).get("toolCount") or 0) for t, _ in plan),
            "resourceCount": sum(((t.get("probe") or {}).get("resourceCount") or 0) for t, _ in plan),
            "promptCount": sum(((t.get("probe") or {}).get("promptCount") or 0) for t, _ in plan),
            "validSchemas": sum(((t.get("probe") or {}).get("validSchemas") or 0) for t, _ in plan),
            "schemaTokens": sum(((t.get("probe") or {}).get("schemaTokens") or 0) for t, _ in plan),
            "timings": {
                "initMs": max((((t.get("probe") or {}).get("timings") or {}).get("initMs") or 0) for t, _ in plan),
                "listMs": max((((t.get("probe") or {}).get("timings") or {}).get("listMs") or 0) for t, _ in plan),
            },
        }
        agg_probe["tools"] = agg_probe["toolCount"]
        agg_probe["resources"] = agg_probe["resourceCount"]
        agg_probe["prompts"] = agg_probe["promptCount"]
        health = _health(all_calls, agg_probe, multi=multi)
        health["servers"] = []
        for t, _ in plan:
            p = t.get("probe") or {}
            tm = p.get("timings") or {}
            scalls = [c for c in all_calls if c.get("serverId") == t["id"]]
            sok = sum(1 for c in scalls if c.get("ok"))
            slat = [c.get("latency_ms") or 0 for c in scalls]
            health["servers"].append({
                "id": t["id"], "name": t.get("name"), "url": t["url"], "transport": t.get("transport", "http"),
                "calls": len(scalls), "ok": sok, "failed": len(scalls) - sok,
                "p50Ms": _percentile(slat, 50), "p95Ms": _percentile(slat, 95),
                "tools": p.get("toolCount") or 0, "resources": p.get("resourceCount") or 0,
                "prompts": p.get("promptCount") or 0, "initMs": tm.get("initMs") or 0,
                "listMs": tm.get("listMs") or 0, "error": p.get("error"),
            })
        agg = _aggregate(results, health, threshold)
        duration_ms = round((time.perf_counter() - started) * 1000)
        report = {
            "id": run["id"],
            "createdAt": run["createdAt"],
            "finishedAt": _now(),
            "targetId": target_rows[0]["id"],
            "targetName": " + ".join(target_names) if multi else target_rows[0].get("name"),
            "targetUrl": target_rows[0]["url"],
            "transport": target_rows[0].get("transport", "http"),
            "targetIds": [t["id"] for t in target_rows],
            "targets": target_summaries,
            "scope": "fleet" if multi else "server",
            "suiteId": req.get("suiteId"),
            "suiteName": suite_name,
            "host": {"label": host["label"], "model": host["model"]},
            "judge": {"label": judge_profile["label"], "model": judge_profile["model"]},
            "threshold": threshold,
            "evalMode": "llm",
            "status": "cancelled" if cancelled else "done",
            "stoppedEarly": cancelled,
            "overall": agg["overall"],
            "passedCases": agg["passedCases"],
            "failedCases": agg["failedCases"],
            "metrics": agg["metrics"],
            "cases": results,
            "health": health,
            "usage": total_usage,
            "durationMs": duration_ms,
            "error": None,
        }
        run["result"] = report
        run["status"] = report["status"]
        storage.save_run(report)
        emit(run, {"type": "run_end", "status": report["status"], "overall": report["overall"], "runId": run["id"]})
    except asyncio.CancelledError:
        run["status"] = "cancelled"
        emit(run, {"type": "run_end", "status": "cancelled", "runId": run["id"]})
    except Exception as exc:
        run["status"] = "error"
        run["error"] = f"{type(exc).__name__}: {exc}"
        run["traceback"] = traceback.format_exc(limit=4)
        emit(run, {"type": "run_end", "status": "error", "error": run["error"]})


def _serialize_trace(trace: dict) -> dict:
    calls = []
    for c in trace.get("calls") or []:
        calls.append({
            "name": c["name"], "exposed": c.get("exposed"), "args": c.get("args") or {},
            "ok": c.get("ok"), "error": c.get("error"), "latency_ms": c.get("latency_ms"),
            "serverId": c.get("serverId"), "serverName": c.get("serverName"),
            "result_text": c.get("result_text"), "turn": c.get("turn", 0),
        })
    turns = []
    for t in trace.get("turns") or []:
        turns.append({
            "user": t.get("user"), "assistant": t.get("assistant"),
            "calls": [c["name"] for c in (t.get("calls") or [])],
        })
    return {"kind": trace.get("kind"), "final_output": trace.get("final_output"), "turns": turns, "calls": calls}


def list_runs(target_id: str | None = None) -> list[dict]:
    return storage.list_runs(target_id)


def get_report(rid: str) -> dict | None:
    live = _RUNS.get(rid)
    if live and live.get("result"):
        return live["result"]
    return storage.get_report(rid)


def get_run_state(rid: str) -> dict | None:
    live = _RUNS.get(rid)
    if live:
        return _public_run(live)
    report = get_report(rid)
    if report:
        return {"id": rid, "status": report.get("status", "done"), "events": [], "result": report, "error": report.get("error"), "meta": {}}
    return None


def _public_run(run: dict) -> dict:
    return {
        "id": run["id"], "status": run["status"], "events": run.get("events", []),
        "result": run.get("result"), "error": run.get("error"), "meta": run.get("meta", {}),
    }
