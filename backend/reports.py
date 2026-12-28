"""Markdown export for a saved run report."""
from __future__ import annotations


def _pct(v) -> str:
    try:
        return f"{float(v) * 100:.0f}%"
    except Exception:
        return "-"


def markdown(report: dict) -> str:
    lines: list[str] = []
    lines.append(f"# MCP Eval Bench report — {report.get('suiteName', 'run')}")
    lines.append("")
    lines.append(f"- Run: `{report.get('id')}`")
    lines.append(f"- Created: {report.get('createdAt')}")
    targets = report.get("targets") or []
    if len(targets) > 1:
        lines.append("- MCP servers (fleet):")
        for t in targets:
            lines.append(f"  - {t.get('name')} — {t.get('url')} ({t.get('transport')})")
    else:
        lines.append(f"- Target: {report.get('targetName')} — {report.get('targetUrl')} ({report.get('transport')})")
    lines.append(f"- Host model: {report.get('host', {}).get('label')} · {report.get('host', {}).get('model')}")
    lines.append(f"- Judge model: {report.get('judge', {}).get('label')} · {report.get('judge', {}).get('model')}")
    lines.append(f"- Eval mode: {report.get('evalMode', 'llm')} · threshold {report.get('threshold')}")
    lines.append("")
    lines.append(f"**Overall score: {report.get('overall', 0):.2f}** · {report.get('passedCases', 0)} pass · {report.get('failedCases', 0)} fail")
    lines.append("")
    lines.append("## Metrics")
    lines.append("")
    lines.append("| Metric | Average | Passed |")
    lines.append("| --- | --- | --- |")
    for m in report.get("metrics", []):
        lines.append(f"| {m['metric']} | {m['avg']:.2f} | {m['passed']} / {m['total']} |")
    lines.append("")
    lines.append("## Cases")
    for c in report.get("cases", []):
        lines.append("")
        lines.append(f"### {c.get('title')} · {c.get('verdict')} · {c.get('score') if c.get('score') is not None else 'n/a'}")
        if c.get("error"):
            lines.append(f"- Error: {c['error']}")
        lines.append(f"- Kind: {c.get('kind')}")
        lines.append(f"- Prompt: {c.get('prompt')}")
        for m in c.get("metrics", []):
            if m.get("error"):
                lines.append(f"- {m['metric']}: error — {m['error']}")
            else:
                lines.append(f"- {m['metric']}: {m['score']:.2f} ({'pass' if m['success'] else 'fail'}) — {m.get('reason', '').strip()}")
        trace = c.get("trace") or {}
        if trace.get("calls"):
            lines.append("- Tool calls:")
            for call in trace["calls"]:
                server = f"[{call.get('serverName')}] " if call.get("serverName") else ""
                lines.append(f"  - {server}`{call['name']}` {call['args']} → {'ok' if call['ok'] else 'error'} · {call.get('latency_ms')} ms")
    health = report.get("health") or {}
    lines.append("")
    lines.append("## Server health (direct checks)")
    lines.append("")
    lines.append(f"- Calls: {health.get('ok', 0)} / {health.get('calls', 0)} ok")
    lines.append(f"- Latency: p50 {health.get('p50Ms', 0)} ms · p95 {health.get('p95Ms', 0)} ms")
    probe = health.get("probe") or {}
    lines.append(f"- Probe: init {probe.get('initMs')} ms · tools/list {probe.get('listMs')} ms · {probe.get('tools')} tools · {probe.get('resources')} resources · {probe.get('prompts')} prompts")
    if health.get("errors"):
        lines.append("- Errors:")
        for e in health["errors"]:
            lines.append(f"  - `{e['tool']}`: {e['error']}")
    lines.append("")
    return "\n".join(lines)
