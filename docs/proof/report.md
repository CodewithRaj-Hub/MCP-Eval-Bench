# MCP Eval Bench report — Playwright proof suite

- Run: `run-72a6b79a`
- Created: 2026-12-27T03:23:37Z
- Target: Playwright — http://localhost:8767/mcp (http)
- Host model: OpenAI · stub-gpt-4o-mini
- Judge model: OpenAI · stub-gpt-4o-mini
- Eval mode: llm · threshold 0.5

**Overall score: 0.67** · 2 pass · 1 fail

## Metrics

| Metric | Average | Passed |
| --- | --- | --- |
| MCPUseMetric | 1.00 | 2 / 2 |
| MultiTurnMCPUseMetric | 0.00 | 0 / 1 |
| MCPTaskCompletionMetric | 0.00 | 0 / 1 |

## Cases

### List the open browser tabs · pass · 1.0
- Kind: single
- Prompt: List all open browser tabs in the browser.
- MCPUseMetric: 1.00 (pass) — [
	The agent called browser_tabs with action=list and answered from the real tool result.
	The agent called browser_tabs with action=list and answered from the real tool result.
]
- Tool calls:
  - `browser_tabs` {'action': 'list'} → ok · 1052 ms

### Check which browser tab is active · pass · 1.0
- Kind: single
- Prompt: Which browser tab is active right now? Check the browser tabs.
- MCPUseMetric: 1.00 (pass) — [
	The agent called browser_tabs with action=list and answered from the real tool result.
	The agent called browser_tabs with action=list and answered from the real tool result.
]
- Tool calls:
  - `browser_tabs` {'action': 'list'} → ok · 1880 ms

### List tabs, then check the active tab · fail · 0.0
- Kind: multi
- Prompt: List all open browser tabs.
- MultiTurnMCPUseMetric: 0.00 (fail) — The agent called browser_tabs with action=list and answered from the real tool result.
- MCPTaskCompletionMetric: 0.00 (fail) — The agent called browser_tabs with action=list and answered from the real tool result.
- Tool calls:
  - `browser_tabs` {'action': 'list'} → ok · 1798 ms
  - `browser_tabs` {'action': 'list'} → ok · 27 ms

## Server health (direct checks)

- Calls: 4 / 4 ok
- Latency: p50 1798 ms · p95 1880 ms
- Probe: init 35 ms · tools/list 29 ms · 25 tools · 0 resources · 0 prompts
