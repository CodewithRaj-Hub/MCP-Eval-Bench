"""DeepEval bridge: judge model wrapper, test cases and MCP metric runs."""
from __future__ import annotations

import asyncio
from typing import Any

from . import config, models


def judge_model(profile: dict):
    """DeepEval judge model that works for OpenAI, OpenRouter and Azure."""
    from deepeval.models import DeepEvalBaseLLM

    class RoutedLLM(DeepEvalBaseLLM):
        def __init__(self, p: dict):
            super().__init__(model=p["model"])
            self.p = p
            self.profile = p

        def load_model(self, *args, **kwargs):
            return self

        def get_model_name(self) -> str:
            return f"{self.p['label']} · {self.p['model']}"

        def generate(self, prompt: str, schema=None, **kwargs):
            message, _ = models.chat(self.p, [{"role": "user", "content": prompt}])
            text = getattr(message, "content", None) or ""
            if schema is not None:
                try:
                    data = models.json_from_text(text)
                    return schema(**data), 0.0
                except Exception:
                    pass
            return text, 0.0

        async def a_generate(self, prompt: str, schema=None, **kwargs):
            return await asyncio.to_thread(self.generate, prompt, schema)

    return RoutedLLM(profile)


def _mcp_server(url: str, transport: str, tools: list[dict], resources: list[dict], prompts: list[dict], probe: dict, server_name: str | None = None, prefix: str = ""):
    from deepeval.test_case import MCPServer

    from mcp.types import Prompt, Resource, Tool

    def _build(cls, rows, rename=False):
        out = []
        for row in rows or []:
            if rename and isinstance(row, dict):
                row = {**row, "name": f"{prefix}{row.get('name', '')}"}
            try:
                out.append(cls.model_validate(row))
            except Exception:
                continue
        return out

    server_kwargs: dict[str, Any] = {
        "server_name": server_name or (probe.get("serverInfo") or {}).get("name") or url,
        "transport": "sse" if transport == "sse" else "streamable-http",
        "available_tools": _build(Tool, tools, rename=bool(prefix)),
    }
    res = _build(Resource, resources)
    if res:
        server_kwargs["available_resources"] = res
    pr = _build(Prompt, prompts)
    if pr:
        server_kwargs["available_prompts"] = pr
    return MCPServer(**server_kwargs)


def build_test_case(case: dict, trace: dict, server: Any):
    from deepeval.test_case import ConversationalTestCase, LLMTestCase, MCPToolCall, Turn

    calls = trace.get("calls") or []

    servers = server if isinstance(server, list) else [server]
    servers = [s for s in servers if s is not None]

    def _tool_call(call: dict):
        result = call.get("result_obj")
        if result is None:
            from mcp.types import CallToolResult, TextContent

            result = CallToolResult(
                content=[TextContent(type="text", text=call.get("result_text") or call.get("error") or "")],
                isError=not call.get("ok", True),
            )
        try:
            return MCPToolCall(name=call.get("exposed") or call["name"], args=call.get("args") or {}, result=result)
        except Exception:
            return None

    if trace.get("kind") == "multi":
        # DeepEval drops any user task with 2 turns or fewer. So each tool call is
        # its own assistant turn, and the final answer is a separate assistant turn.
        # A task with no tool calls still gets an empty tool turn, so it is scored.
        turns = []
        for t in trace.get("turns") or []:
            turns.append(Turn(role="user", content=t.get("user") or ""))
            tc = [x for x in (_tool_call(c) for c in (t.get("calls") or [])) if x is not None]
            for call in tc or [None]:
                turns.append(Turn(role="assistant", content="", mcp_tools_called=[call] if call else []))
            turns.append(Turn(role="assistant", content=t.get("assistant") or ""))
        return ConversationalTestCase(turns=turns, mcp_servers=servers)

    tool_calls = [x for x in (_tool_call(c) for c in calls) if x is not None]
    return LLMTestCase(
        input=case.get("prompt") or "",
        actual_output=trace.get("final_output") or "",
        mcp_servers=servers,
        mcp_tools_called=tool_calls or None,
    )


async def run_metrics(case: dict, trace: dict, server: Any, judge: Any, threshold: float) -> list[dict]:
    """Run the standard MCP metrics for one case. Errors are kept per metric."""
    from deepeval.metrics import MCPTaskCompletionMetric, MCPUseMetric, MultiTurnMCPUseMetric

    test_case = build_test_case(case, trace, server)
    multi = trace.get("kind") == "multi"
    plan: list[tuple[str, Any]] = []
    if multi:
        plan.append(("MultiTurnMCPUseMetric", MultiTurnMCPUseMetric(threshold=threshold, model=judge, eval_mode="llm", async_mode=True)))
        plan.append(("MCPTaskCompletionMetric", MCPTaskCompletionMetric(threshold=threshold, model=judge, eval_mode="llm", async_mode=True)))
    else:
        plan.append(("MCPUseMetric", MCPUseMetric(threshold=threshold, model=judge, eval_mode="llm", async_mode=True)))

    results: list[dict] = []
    for name, metric in plan:
        try:
            await metric.a_measure(test_case)
            results.append({
                "metric": name,
                "score": round(float(metric.score if metric.score is not None else 0.0), 4),
                "reason": metric.reason or "",
                "success": bool(metric.success),
                "threshold": threshold,
                "error": None,
            })
        except Exception as exc:
            results.append({
                "metric": name, "score": 0.0, "reason": "",
                "success": False, "threshold": threshold,
                "error": f"{type(exc).__name__}: {exc}",
            })
    return results
