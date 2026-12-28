"""MCP audit: deterministic checks on tools, prompts and resources.

Rules are based on the MCP spec and published tool-writing guides. The audit
never edits the server. Every score and finding is computed by code, so the
result is repeatable.
"""
from __future__ import annotations

import re
import time

CHECK_LABELS = [
    ("name", "Action name"),
    ("description", "What it does"),
    ("when", "When to use it"),
    ("limits", "Limits and side effects"),
    ("params", "Parameters"),
    ("output", "Output schema"),
    ("annotations", "Title and hints"),
    ("overlap", "One job, no overlap"),
]

# 6 columns shown in the summary row.
TABLE_CHECKS = ["name", "description", "params", "output", "annotations", "overlap"]
CHECK_LABEL_MAP = dict(CHECK_LABELS)

# Weights add up to 10.0, so a tool that misses every check scores 0.0.
AUDIT_WEIGHTS = {
    "name": 1.5,
    "description": 1.5,
    "when": 1.0,
    "limits": 1.0,
    "params": 1.5,
    "output": 1.0,
    "annotations": 1.0,
    "overlap": 1.5,
}

READ_VERBS = {"get", "list", "search", "find", "read", "fetch", "lookup", "retrieve", "show", "view", "query"}
WRITE_VERBS = {"create", "add", "open", "new", "log", "make", "post", "send", "submit", "insert"}
CHANGE_VERBS = {"update", "edit", "modify", "patch", "set", "change", "close", "resolve", "assign"}
DELETE_VERBS = {"delete", "remove", "drop", "cancel", "purge", "destroy"}
VERB_GROUPS = [READ_VERBS, WRITE_VERBS, CHANGE_VERBS, DELETE_VERBS]

WHEN_RE = re.compile(
    r"\b(use (this|it|when|to|for)|when (you|the|a|an|to|asking)|call (this|when)|"
    r"if the user|for (finding|getting|creating|updating|deleting|checking|searching|looking)|"
    r"prefer this|instead of)\b",
    re.I,
)
LIMIT_RE = re.compile(
    r"\b(side effect|destructive|irreversible|permanent|cannot be undone|read[- ]only|"
    r"does not (change|modify|delete|send)|no changes|deletes|removes|sends|charges|"
    r"modifies|overwrites|creates a new)\b",
    re.I,
)
OUTPUT_RE = re.compile(r"\b(return(s|ed)?|output|response|result|list of|array of|json)\b", re.I)
NAME_RE = re.compile(r"^[a-z][a-z0-9_\-]*$")
STOP = {
    "the", "a", "an", "of", "for", "to", "and", "or", "by", "in", "on", "from", "with",
    "one", "this", "that", "all", "get", "returns", "return", "list", "new", "id",
}


def _words(text: str) -> set[str]:
    parts = re.findall(r"[a-z0-9]+", (text or "").lower().replace("_", " ").replace("-", " "))
    return {p for p in parts if len(p) > 1 and p not in STOP}


def _name_tokens(name: str) -> list[str]:
    return [p for p in re.split(r"[^a-z0-9]+", (name or "").lower()) if p]


def _verb_group(word: str) -> int:
    for i, group in enumerate(VERB_GROUPS):
        if word in group:
            return i
    return -1


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _overlaps(tools: list[dict], scores: dict[str, float]) -> tuple[dict[str, list[str]], list[dict]]:
    """Find tools that likely do the same job. Returns (tool -> group ids, groups)."""
    # Words that appear in most tools (for example "browser") do not show
    # that two tools do the same job. Drop them before comparing.
    counts: dict[str, int] = {}
    for t in tools:
        for w in _words((t.get("name") or "").replace("_", " ") + " " + (t.get("description") or "")):
            counts[w] = counts.get(w, 0) + 1
    common = {w for w, c in counts.items() if c > max(2, int(0.3 * len(tools)))}

    info = []
    for t in tools:
        toks = _name_tokens(t["name"])
        verb = toks[0] if toks else ""
        info.append({
            "name": t["name"],
            "verb": verb,
            "group": _verb_group(verb),
            "name_words": (set(toks) - STOP) - common,
            "desc_words": _words(t.get("description") or "") - common,
        })
    parent = list(range(len(info)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(i: int, j: int) -> None:
        parent[find(i)] = find(j)

    for i in range(len(info)):
        for j in range(i + 1, len(info)):
            a, b = info[i], info[j]
            same_action = a["group"] != -1 and a["group"] == b["group"]
            shared_verb = a["verb"] and a["verb"] == b["verb"]
            name_sim = _jaccard(a["name_words"], b["name_words"])
            desc_sim = _jaccard(a["desc_words"], b["desc_words"])
            shared_noun = bool((a["name_words"] & b["name_words"]) or (a["desc_words"] & b["desc_words"]))
            if (same_action or shared_verb) and (name_sim >= 0.32 or desc_sim >= 0.45 or (shared_verb and desc_sim >= 0.3)):
                union(i, j)
            elif name_sim >= 0.5 and shared_noun:
                union(i, j)

    clusters: dict[int, list[dict]] = {}
    for i, item in enumerate(info):
        clusters.setdefault(find(i), []).append(item)

    group_of: dict[str, list[str]] = {}
    groups: list[dict] = []
    gi = 0
    for members in clusters.values():
        if len(members) < 2:
            continue
        gi += 1
        gid = f"O{gi}"
        ranked = sorted(members, key=lambda m: scores.get(m["name"], 0), reverse=True)
        keep = ranked[0]
        names = [m["name"] for m in members]
        for m in members:
            group_of.setdefault(m["name"], []).append(gid)
        tool_rows = []
        for idx, m in enumerate(ranked):
            role = "keep" if idx == 0 else "merge"
            tool_rows.append({"name": m["name"], "score": round(scores.get(m["name"], 0), 1), "role": role})
        shared = sorted(_words(" ".join(m["name"] for m in members)) - {keep["verb"]})
        topic = " ".join(shared[:3]) or "the same task"
        groups.append({
            "id": gid,
            "title": f"Repeated job: {topic}",
            "tools": tool_rows,
            "why": (
                f"{len(members)} tools ({', '.join(names)}) use similar action words and descriptions. "
                "An assistant can pick the wrong one, or call more than one, and get duplicate results or side effects."
            ),
            "action": (
                f"Keep {keep['name']} as the main tool and make its description name the task clearly. "
                f"Merge {', '.join(names[1:])} into it, or remove them. If both must stay, say in each "
                "description when to use it and name the sibling tool to avoid."
            ),
        })
    return group_of, groups


def _check_tool(tool: dict, group_of: dict[str, list[str]]) -> dict:
    name = tool.get("name") or ""
    desc = (tool.get("description") or "").strip()
    schema = tool.get("inputSchema") or {}
    props = schema.get("properties") or {}
    required = schema.get("required") or []
    annotations = tool.get("annotations") or {}
    if hasattr(annotations, "model_dump"):
        annotations = annotations.model_dump(exclude_none=True)

    checks: dict[str, bool] = {}
    findings: list[str] = []
    fixes: list[str] = []
    details: list[dict] = []

    def add(key: str, passed: bool, finding: str = "", fix: str = "", note: str = "") -> None:
        checks[key] = bool(passed)
        details.append({
            "key": key,
            "label": CHECK_LABEL_MAP.get(key, key),
            "passed": bool(passed),
            "finding": "" if passed else finding,
            "fix": "" if passed else fix,
            "note": note if passed else "",
        })
        if not passed:
            if finding:
                findings.append(finding)
            if fix:
                fixes.append(fix)

    # 1. action name
    ok = bool(NAME_RE.match(name)) and 3 <= len(name) <= 64
    toks = _name_tokens(name)
    if ok and toks and toks[0] not in READ_VERBS | WRITE_VERBS | CHANGE_VERBS | DELETE_VERBS:
        ok = len(toks) >= 2
    add(
        "name", ok,
        finding="The name does not start with an action verb in snake_case (for example get_order).",
        fix="Rename it to verb_noun in snake_case, for example get_order or search_articles.",
        note=f"{name} is a clear snake_case action name.",
    )

    # 2. description says what it does
    ok = len(desc) >= 25 and len(_words(desc)) >= 3
    add(
        "description", ok,
        finding="The description is missing or too short to say what the tool does.",
        fix=(
            f'Write one sentence that says what {name} does and what it returns, for example: '
            f'"Get one {toks[-1] if toks else "record"} by its id and return its current fields."'
        ),
        note="The description says what the tool does.",
    )

    # 3. description says when to use it
    ok = bool(WHEN_RE.search(desc)) or len(desc) >= 140
    add(
        "when", ok,
        finding="The description does not say when to use this tool (or when to use another tool instead).",
        fix="Add a sentence that starts with 'Use this when ...' and name any sibling tool to avoid.",
        note="The description says when to use this tool.",
    )

    # 4. limits and side effects
    has_hint = annotations.get("readOnlyHint") is True or annotations.get("destructiveHint") is True
    ok = bool(LIMIT_RE.search(desc)) or has_hint
    add(
        "limits", ok,
        finding="The description does not state side effects or limits, and no read/destructive hint is set.",
        fix="Say if the tool only reads data or changes it, and what cannot be undone. Add readOnlyHint or destructiveHint.",
        note="Limits and side effects are stated.",
    )

    # 5. parameters
    missing_desc = [k for k in props if not (isinstance(props[k], dict) and (props[k].get("description") or props[k].get("title")))]
    bad_required = [k for k in required if k not in props]
    ok = not missing_desc and not bad_required
    param_findings = []
    param_fixes = []
    if missing_desc:
        param_findings.append("These parameters have no description: " + ", ".join(missing_desc[:8]) + ".")
        param_fixes.append("Add a short description to each parameter: what it means, its format and one example value.")
    if bad_required:
        param_findings.append("Required parameters are not defined in properties: " + ", ".join(bad_required) + ".")
        param_fixes.append("Define every required parameter in properties, or remove it from required.")
    add(
        "params", ok,
        finding=" ".join(param_findings),
        fix=" ".join(param_fixes),
        note=f"All {len(props)} parameter(s) are described and required names are valid." if props else "This tool takes no parameters.",
    )

    # 6. output schema
    ok = bool(tool.get("outputSchema")) or bool(OUTPUT_RE.search(desc))
    add(
        "output", ok,
        finding="The tool has no outputSchema and the description does not say what it returns.",
        fix="Add an outputSchema, or state the return shape in the description (fields and format).",
        note="The result shape is declared or described.",
    )

    # 7. title and hints
    ok = bool(tool.get("title")) and isinstance(annotations, dict) and ("readOnlyHint" in annotations or "destructiveHint" in annotations)
    add(
        "annotations", ok,
        finding="The tool has no title, or no readOnlyHint / destructiveHint annotation.",
        fix="Add a short human title and set readOnlyHint=true for read-only tools, destructiveHint=true for destructive tools.",
        note="The tool has a title and a read or destructive hint.",
    )

    # 8. overlap handled after grouping
    add(
        "overlap", True,
        finding="This tool repeats the job of another tool in the same server.",
        fix="Keep one tool for this job, or make the descriptions say when to use each one.",
        note="No other tool does the same job.",
    )

    weights = AUDIT_WEIGHTS
    score = 10.0 - sum(w for k, w in weights.items() if k != "overlap" and not checks[k])
    return {"checks": checks, "findings": findings, "fixes": fixes, "details": details, "score": score}


def _simple_score(desc: str, extra_ok: bool, extra_fix: str) -> dict:
    checks = {"description": len((desc or "").strip()) >= 20, "detail": bool(extra_ok)}
    findings: list[str] = []
    fixes: list[str] = []
    if not checks["description"]:
        findings.append("The description is missing or too short.")
        fixes.append("Describe what it returns in one sentence.")
    if not checks["detail"]:
        findings.append(extra_fix)
    score = 10.0 - (4.0 if not checks["description"] else 0.0) - (2.5 if not checks["detail"] else 0.0)
    return {"checks": checks, "findings": findings, "fixes": fixes, "score": score}


def _verdict(score: float) -> str:
    if score >= 7.5:
        return "pass"
    if score >= 5.5:
        return "needs"
    return "fail"


def audit_probe(probe: dict) -> dict:
    """Build the full audit from a probe result."""
    tools = probe.get("tools") or []
    resources = probe.get("resources") or []
    prompts = probe.get("prompts") or []

    prelim: dict[str, dict] = {}
    for t in tools:
        prelim[t["name"]] = _check_tool(t, {})
    raw_scores = {name: r["score"] for name, r in prelim.items()}
    group_of, groups = _overlaps(tools, raw_scores)

    tool_rows: list[dict] = []
    final_scores: dict[str, float] = {}
    for t in tools:
        name = t["name"]
        r = prelim[name]
        checks = dict(r["checks"])
        findings = list(r["findings"])
        fixes = list(r["fixes"])
        in_group = group_of.get(name, [])
        checks["overlap"] = not bool(in_group)
        score = r["score"] + (0.0 if checks["overlap"] else -AUDIT_WEIGHTS["overlap"])
        score = round(max(0.0, min(10.0, score)), 1)
        details = [dict(d) for d in r["details"]]
        overlap_detail = next((d for d in details if d["key"] == "overlap"), None)
        if overlap_detail is not None:
            if in_group:
                overlap_fix = "Keep one tool for this job, or make the descriptions say when to use each one."
                overlap_detail.update({
                    "passed": False,
                    "finding": "This tool repeats the job of another tool in group " + ", ".join(in_group) + ".",
                    "fix": overlap_fix,
                    "note": "",
                })
                findings.append(overlap_detail["finding"])
                fixes.append(overlap_fix)
            else:
                overlap_detail.update({"passed": True, "finding": "", "fix": "", "note": "No other tool does the same job."})
        final_scores[name] = score
        tool_rows.append({
            "name": name,
            "title": t.get("title") or "",
            "desc": (t.get("description") or "").strip(),
            "score": score,
            "verdict": _verdict(score),
            "checks": checks,
            "checkDetails": details,
            "findings": findings,
            "fixes": fixes,
            "group": in_group,
            "schema": _schema_note(t),
        })
    for g in groups:
        for row in g["tools"]:
            row["score"] = final_scores.get(row["name"], row["score"])

    prompt_rows = []
    for p in prompts:
        args = p.get("arguments") or []
        missing = [a.get("name") for a in args if isinstance(a, dict) and not a.get("description")]
        r = _simple_score(p.get("description") or "", not missing, "Some arguments have no description" + (": " + ", ".join(str(m) for m in missing[:6]) if missing else ".") + ".")
        score = round(r["score"], 1)
        prompt_rows.append({
            "name": p.get("name") or "", "desc": (p.get("description") or "").strip(),
            "meta": f"args: {', '.join(str(a.get('name')) for a in args if isinstance(a, dict)) or 'none'}" + (" · all described" if not missing else " · missing descriptions"),
            "score": score, "verdict": _verdict(score), "findings": r["findings"], "fixes": r["fixes"],
        })
    resource_rows = []
    for res in resources:
        mime_ok = bool(res.get("mimeType"))
        r = _simple_score(res.get("description") or "", mime_ok, "mimeType is missing.")
        score = round(r["score"], 1)
        resource_rows.append({
            "name": res.get("uri") or res.get("name") or "", "desc": (res.get("description") or "").strip(),
            "meta": f"name: {res.get('name') or 'missing'} · mimeType: {res.get('mimeType') or 'missing'}",
            "score": score, "verdict": _verdict(score), "findings": r["findings"], "fixes": r["fixes"],
        })

    counts = {"pass": 0, "needs": 0, "fail": 0}
    for row in tool_rows:
        counts[row["verdict"]] += 1
    readiness = round((sum(final_scores.values()) / len(tool_rows)) * 10) if tool_rows else 0
    return {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "toolCount": len(tools),
        "resourceCount": len(resources),
        "promptCount": len(prompts),
        "readiness": readiness,
        "counts": counts,
        "tools": tool_rows,
        "overlaps": groups,
        "prompts": prompt_rows,
        "resources": resource_rows,
        "checkLabels": CHECK_LABELS,
        "tableChecks": TABLE_CHECKS,
        "method": "Rule-based checks on real probe data: names, description text, input schemas, output schemas, annotations, and name/description similarity for repeated tools.",
    }


def combine_audits(rows: list[dict]) -> dict:
    """Merge per-server audits into one overview for the MCP Audit page.

    `rows` items: {targetId, targetName, url, transport, audit, error}.
    Overlap detection stays inside each server. Tool, prompt and resource rows
    keep their server id and name so the page can label each one.
    """
    servers: list[dict] = []
    tools: list[dict] = []
    overlaps: list[dict] = []
    prompts: list[dict] = []
    resources: list[dict] = []
    counts = {"pass": 0, "needs": 0, "fail": 0}
    scores: list[float] = []
    last_at = ""
    for row in rows:
        tid = row.get("targetId") or ""
        name = row.get("targetName") or tid
        a = row.get("audit")
        if not a:
            servers.append({
                "id": tid, "name": name, "url": row.get("url"),
                "transport": row.get("transport") or "http", "ok": False,
                "error": row.get("error") or "Probe failed.",
                "toolCount": 0, "resourceCount": 0, "promptCount": 0,
                "readiness": 0, "counts": {"pass": 0, "needs": 0, "fail": 0}, "overlaps": 0,
            })
            continue
        sc = a.get("counts") or {}
        servers.append({
            "id": tid, "name": name, "url": row.get("url"),
            "transport": row.get("transport") or "http", "ok": True, "error": None,
            "toolCount": a.get("toolCount") or 0,
            "resourceCount": a.get("resourceCount") or 0,
            "promptCount": a.get("promptCount") or 0,
            "readiness": a.get("readiness") or 0,
            "counts": {k: int(sc.get(k) or 0) for k in counts},
            "overlaps": len(a.get("overlaps") or []),
        })
        for k in counts:
            counts[k] += int(sc.get(k) or 0)
        for t in a.get("tools") or []:
            scores.append(float(t.get("score") or 0))
            tools.append({**t, "serverId": tid, "serverName": name, "key": f"{tid}|{t.get('name', '')}"})
        for g in a.get("overlaps") or []:
            overlaps.append({**g, "serverId": tid, "serverName": name})
        for p in a.get("prompts") or []:
            prompts.append({**p, "serverId": tid, "serverName": name})
        for r in a.get("resources") or []:
            resources.append({**r, "serverId": tid, "serverName": name})
        if (a.get("generatedAt") or "") > last_at:
            last_at = a["generatedAt"]
    return {
        "mode": "all",
        "generatedAt": last_at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "servers": servers,
        "toolCount": sum(s["toolCount"] for s in servers),
        "resourceCount": sum(s["resourceCount"] for s in servers),
        "promptCount": sum(s["promptCount"] for s in servers),
        "readiness": round((sum(scores) / len(scores)) * 10) if scores else 0,
        "counts": counts,
        "tools": tools,
        "overlaps": overlaps,
        "prompts": prompts,
        "resources": resources,
        "checkLabels": CHECK_LABELS,
        "tableChecks": TABLE_CHECKS,
        "method": "Rule-based checks on real probe data for every connected server. Overlap detection runs inside each server.",
    }


def _schema_note(tool: dict) -> str:
    schema = tool.get("inputSchema") or {}
    props = schema.get("properties") or {}
    required = schema.get("required") or []
    lines = [f"parameters: {', '.join(props) or 'none'}"]
    lines.append(f"required: {', '.join(required) or 'none'}")
    lines.append(f"outputSchema: {'yes' if tool.get('outputSchema') else 'no'}")
    ann = tool.get("annotations") or {}
    if hasattr(ann, "model_dump"):
        ann = ann.model_dump(exclude_none=True)
    if ann:
        lines.append("annotations: " + ", ".join(f"{k}={v}" for k, v in ann.items()))
    return "\n".join(lines)
