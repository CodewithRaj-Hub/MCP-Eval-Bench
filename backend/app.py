"""MCP Eval Bench backend: FastAPI app for targets, suites, audit, runs and reports."""
from __future__ import annotations

import asyncio
import re
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import audit, config, models, reports, runner, suites, targets

_MODELS_CACHE: dict[str, tuple[float, list[str], str | None, str]] = {}
_MODELS_TTL = 300.0

ROOT = Path(__file__).resolve().parents[1]
PROTO = ROOT / "prototype"

app = FastAPI(title="MCP Eval Bench", version="0.1.0")


@app.middleware("http")
async def no_cache_ui(request: Request, call_next):
    """Stop the browser from serving an old UI file after an update."""
    response = await call_next(request)
    path = request.url.path
    if path == "/" or path.endswith((".html", ".js", ".css")):
        response.headers["Cache-Control"] = "no-store, max-age=0"
    return response


def _err(exc: Exception, code: int = 400) -> HTTPException:
    detail = re.sub(r"sk-[A-Za-z0-9_\-]+", "sk-***", str(exc))
    return HTTPException(status_code=code, detail=detail)


@app.get("/api/models")
def api_models(refresh: bool = False):
    """List chat models each ready profile can use. Keys stay on the server."""
    env = config.read_env()
    out: dict[str, dict] = {}
    for p in config.profiles(env):
        entry: dict = {"models": [p["model"]] if p.get("model") else [], "ok": False, "error": None, "source": "configured"}
        if p.get("ready"):
            key = f"{p['id']}|{p.get('baseUrl') or ''}|{p['model']}"
            now = time.time()
            cached = _MODELS_CACHE.get(key)
            if cached and not refresh and now - cached[0] < _MODELS_TTL:
                found, err, source = cached[1], cached[2], cached[3]
            else:
                try:
                    runtime = config.resolve_profile(p["id"], None, env)
                    found, source = models.list_models_source(runtime, timeout=10.0)
                    err = None
                except Exception as exc:
                    found, source = [], "configured"
                    err = f"Could not load the model list from {p['label']} ({type(exc).__name__})."
                _MODELS_CACHE[key] = (now, found, err, source)
            if found and source in ("provider", "extra"):
                if p["model"] and p["model"] not in found:
                    found = [p["model"], *found]
                entry = {"models": found, "ok": True, "error": None, "source": source}
            elif found and p["provider"] == "azure":
                entry["models"] = found
                entry["error"] = (
                    "The Azure gateway did not return a deployment list. Paste deployment names from the "
                    "Azure deployments page into More deployments / models, then press Save."
                )
            else:
                if found:
                    entry["models"] = found
                entry["error"] = err or f"{p['label']} returned no models."
        out[p["id"]] = entry
    return {"models": out}


@app.post("/api/settings/roles")
def api_save_roles(payload: dict):
    """Save the model profile and model for the host, judge and generator roles."""
    try:
        return {"ok": True, "status": config.save_roles(payload)}
    except Exception as exc:
        raise _err(exc)


@app.post("/api/settings/profiles/{pid}")
def api_update_profile(pid: str, payload: dict):
    """Update one profile: API key, base URL, model, Azure fields or extra models."""
    try:
        profile = config.update_profile(pid, payload)
    except Exception as exc:
        raise _err(exc)
    _MODELS_CACHE.clear()
    return {"ok": True, "profile": profile, "status": config.status()}


@app.post("/api/settings/providers")
def api_add_provider(payload: dict):
    """Add a new OpenAI-compatible provider profile. Its key goes to .env."""
    try:
        profile = config.add_custom_provider(
            payload.get("label") or "", payload.get("baseUrl") or "",
            payload.get("apiKey") or "", payload.get("model") or "",
        )
    except Exception as exc:
        raise _err(exc)
    _MODELS_CACHE.clear()
    return {"ok": True, "profile": profile, "status": config.status()}


@app.delete("/api/settings/providers/{pid}")
def api_remove_provider(pid: str):
    """Remove a provider that was added on the Models page."""
    try:
        config.remove_custom_provider(pid)
    except Exception as exc:
        raise _err(exc)
    _MODELS_CACHE.clear()
    return {"ok": True, "status": config.status()}


@app.get("/api/status")
def api_status():
    return config.status()


@app.get("/api/targets")
def api_targets():
    return {"targets": targets.public_list()}


@app.post("/api/targets")
async def api_add_target(payload: dict):
    try:
        return await targets.add_target(
            payload.get("name") or "", payload.get("url") or "",
            payload.get("transport") or "http", payload.get("headers") or None,
        )
    except Exception as exc:
        raise _err(exc)


@app.post("/api/targets/{tid}/probe")
async def api_probe_target(tid: str):
    try:
        return await targets.reprobe(tid)
    except Exception as exc:
        raise _err(exc, 404)


@app.post("/api/targets/{tid}/tools/call")
async def api_call_tool(tid: str, payload: dict):
    try:
        return await targets.call_tool(tid, payload.get("name") or "", payload.get("args") or {})
    except KeyError as exc:
        raise _err(exc, 404)
    except Exception as exc:
        raise _err(exc)


@app.delete("/api/targets/{tid}")
def api_delete_target(tid: str):
    targets.remove_target(tid)
    return {"ok": True}


def _audit_result(target: dict, probe: dict) -> dict:
    tid = target["id"]
    name = target.get("name") or tid
    result = audit.audit_probe(probe)
    result.update({"mode": "server", "targetId": tid, "targetName": name, "serverId": tid, "serverName": name})
    for row in result.get("tools") or []:
        row["serverId"] = tid
        row["serverName"] = name
        row["key"] = f"{tid}|{row.get('name', '')}"
    for row in (result.get("prompts") or []) + (result.get("resources") or []):
        row["serverId"] = tid
        row["serverName"] = name
    for g in result.get("overlaps") or []:
        g["serverId"] = tid
        g["serverName"] = name
    return result


async def _audit_row(t: dict, refresh: bool) -> dict:
    tid = t["id"]
    name = t.get("name") or tid
    if refresh:
        await targets.reprobe(tid)
    target = targets.get_target(tid) or t
    probe = target.get("probe") or {}
    row = {
        "targetId": tid, "targetName": name, "url": target.get("url"),
        "transport": target.get("transport", "http"),
    }
    if not probe.get("ok"):
        return {**row, "audit": None, "error": probe.get("error") or "Probe failed."}
    return {**row, "audit": _audit_result(target, probe), "error": None}


@app.get("/api/audit")
async def api_audit_all():
    """Audit every active server together. Probe data comes from the saved probe."""
    rows = await asyncio.gather(*[_audit_row(t, False) for t in targets.public_list()])
    return audit.combine_audits(list(rows))


@app.post("/api/audit")
async def api_audit_all_refresh():
    """Probe every active server again, then audit all of them together."""
    rows = await asyncio.gather(*[_audit_row(t, True) for t in targets.public_list()])
    return audit.combine_audits(list(rows))


@app.get("/api/targets/{tid}/audit")
async def api_audit(tid: str):
    target = targets.get_target(tid)
    if not target:
        raise HTTPException(status_code=404, detail="Target not found.")
    probe = target.get("probe") or {}
    if not probe.get("ok"):
        raise HTTPException(status_code=400, detail="Target is not connected. Probe it again.")
    return _audit_result(target, probe)


@app.post("/api/targets/{tid}/audit")
async def api_audit_refresh(tid: str):
    target = targets.get_target(tid)
    if not target:
        raise HTTPException(status_code=404, detail="Target not found.")
    fresh = await targets.reprobe(tid)
    probe = fresh.get("probe") or {}
    if not probe.get("ok"):
        raise HTTPException(status_code=400, detail=probe.get("error") or "Probe failed.")
    return _audit_result(fresh, probe)


@app.get("/api/suites")
def api_suites(targetId: str | None = None):
    return {"suites": suites.list_suites(targetId)}


@app.post("/api/suites")
def api_create_suite(payload: dict):
    try:
        return suites.create_suite(
            payload.get("targetId") or "", payload.get("name") or "",
            scope=payload.get("scope") or "server", target_ids=payload.get("targetIds") or None,
        )
    except Exception as exc:
        raise _err(exc)


@app.put("/api/suites/{sid}")
def api_update_suite(sid: str, payload: dict):
    try:
        return suites.update_suite(sid, payload)
    except Exception as exc:
        raise _err(exc, 404)


@app.delete("/api/suites/{sid}")
def api_delete_suite(sid: str):
    suites.delete_suite(sid)
    return {"ok": True}


@app.post("/api/suites/{sid}/generate")
def api_generate(sid: str, payload: dict | None = None):
    payload = payload or {}
    try:
        return suites.generate_for_suite(sid, payload.get("profile"), payload.get("model") or None, int(payload.get("count") or 5))
    except Exception as exc:
        raise _err(exc)


@app.post("/api/suites/{sid}/cases")
def api_add_case(sid: str, payload: dict):
    status = "ready" if payload.get("status") == "ready" else "draft"
    try:
        return suites.add_case(sid, payload.get("case") or payload, status)
    except Exception as exc:
        raise _err(exc)


@app.put("/api/suites/{sid}/cases/{cid}")
def api_update_case(sid: str, cid: str, payload: dict):
    try:
        return suites.update_case(sid, cid, payload)
    except Exception as exc:
        raise _err(exc, 404)


@app.delete("/api/suites/{sid}/cases/{cid}")
def api_delete_case(sid: str, cid: str):
    suites.delete_case(sid, cid)
    return {"ok": True}


@app.post("/api/eval/runs")
async def api_create_run(payload: dict):
    run = runner.create_run(payload)
    run["task"] = asyncio.create_task(runner.execute_run(run))
    return {"runId": run["id"]}


@app.post("/api/eval/runs/{rid}/cancel")
def api_cancel_run(rid: str):
    """Stop a run. Completed cases stay in a partial report."""
    try:
        return runner.cancel_run(rid)
    except KeyError as exc:
        raise _err(exc, 404)


@app.get("/api/eval/runs")
def api_list_runs(targetId: str | None = None):
    return {"runs": runner.list_runs(targetId)}


@app.get("/api/eval/runs/{rid}")
def api_get_run(rid: str):
    state = runner.get_run_state(rid)
    if not state:
        raise HTTPException(status_code=404, detail="Run not found.")
    return state


@app.get("/api/eval/runs/{rid}/events")
async def api_run_events(rid: str, request: Request):
    async def gen():
        cursor = 0
        idle = 0
        while True:
            if await request.is_disconnected():
                break
            state = runner.get_run_state(rid)
            if not state:
                yield "event: error\ndata: {\"error\":\"Run not found\"}\n\n"
                break
            events = state.get("events") or []
            while cursor < len(events):
                import json

                yield f"data: {json.dumps(events[cursor], ensure_ascii=False)}\n\n"
                cursor += 1
                idle = 0
            if state.get("status") in ("done", "error", "cancelled"):
                import json

                yield f"event: end\ndata: {json.dumps({'status': state.get('status'), 'error': state.get('error'), 'runId': rid})}\n\n"
                break
            idle += 1
            await asyncio.sleep(0.35)

    return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/eval/runs/{rid}/report.json")
def api_report_json(rid: str):
    report = runner.get_report(rid)
    if not report:
        raise HTTPException(status_code=404, detail="Report not found.")
    return JSONResponse(report)


@app.get("/api/eval/runs/{rid}/report.md")
def api_report_md(rid: str):
    report = runner.get_report(rid)
    if not report:
        raise HTTPException(status_code=404, detail="Report not found.")
    return PlainTextResponse(reports.markdown(report), media_type="text/markdown")


if PROTO.exists():
    app.mount("/", StaticFiles(directory=str(PROTO), html=True), name="prototype")


@app.get("/")
def index():
    return FileResponse(PROTO / "index.html")
