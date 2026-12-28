# MCP Eval Bench — concept and build plan

New app version built from the `CodeModeMCP` repo. It keeps the same "LangChain ice" look (ice paper, azure and navy accents, Instrument Serif titles, JetBrains Mono labels, white/ice lanes) and changes the core product to **MCP evaluation with DeepEval**.

Project name: **MCP Eval Bench**. Project folder: `MCP_Eval_Bench/`.

This document is the proposal. Mock screens are in `MCP_Eval_Bench/mockups/index.html` (Cockpit, MCP Audit, Report, How it works drawer).

**Build status:** the backend and real UI are built in `MCP_Eval_Bench/backend/` and `MCP_Eval_Bench/prototype/`. See `README.md` for run steps and what was tested. Azure OpenAI uses the Bearer-key gateway URL shape given by the user (`/api/openai/deployments/{deployment}/chat/completions?api-version=...`). The audit is rule-based and deterministic (no LLM rewrite pass yet).

---

## 1. Research: what DeepEval does for MCP

Sources checked: DeepEval docs (`deepeval.com/docs/evaluation-mcp`, `/docs/getting-started-mcp`, `/docs/metrics-mcp-use`, `/docs/metrics-multi-turn-mcp-use`, `/docs/metrics-mcp-task-completion`, `/docs/metrics-tool-correctness`), GitHub `confident-ai/deepeval` source files, and PyPI. Current PyPI version at research time: **4.3.7** (Dec 1, 2026).

### 1.1 The key fact

DeepEval evaluates an **MCP-using host/agent**, not an MCP server directly.

- DeepEval does **not** connect to MCP servers.
- DeepEval does **not** open stdio/HTTP sessions or call tools.
- The app must act as the MCP client: connect, list primitives, run the agent/task, call real tools, and record the calls and results.
- Then the app turns that real run into a DeepEval test case and passes it to the metrics.
- DeepEval's MCP metrics are **LLM-as-judge** metrics. They return a score in `0..1`, a written reason, and a pass/fail result against a threshold (default `0.5`).

So our app has to do two jobs:

1. **MCP client + evaluation host**: connect to any MCP URL, run real tasks, record the trajectory, time the calls.
2. **DeepEval bridge**: build `MCPServer`, `MCPToolCall`, `LLMTestCase` / `ConversationalTestCase` objects and run DeepEval metrics.

### 1.2 Exact DeepEval API

Install (no `[mcp]` extra exists; `mcp` is a separate SDK dependency):

```bash
pip install -U deepeval mcp
```

Test-case objects (Python, from `deepeval.test_case` / `deepeval.test_case.mcp`):

- `MCPServer(server_name=..., transport="streamable-http" | "sse" | "stdio", available_tools=[...], available_resources=[...], available_prompts=[...])`
  - `transport` is metadata only; it does not change evaluation.
  - `available_tools` takes the `mcp.types.Tool` objects from `session.list_tools().tools`.
  - `available_resources` / `available_prompts` are optional.
- `MCPToolCall(name=..., args=..., result=...)`
  - `result` is the `CallToolResult` returned by `session.call_tool(...)`, unchanged.
- `MCPResourceCall(uri=..., result=...)`, `MCPPromptCall(name=..., result=...)`.
- Single-turn: `LLMTestCase(input=..., actual_output=..., mcp_servers=[MCPServer(...)], mcp_tools_called=[MCPToolCall(...)], mcp_resources_called=[...], mcp_prompts_called=[...])`.
- Multi-turn: `ConversationalTestCase(turns=[Turn(...), ...], mcp_servers=[MCPServer(...)])`.
  - `Turn(role="user"|"assistant", content=..., mcp_tools_called=[...], mcp_resources_called=[...], mcp_prompts_called=[...])`.
  - Attach the calls made in an assistant turn to that `Turn`.

Connecting to servers is done with the MCP SDK, not DeepEval:
- Remote/local Streamable HTTP: `mcp.client.streamable_http.streamablehttp_client(url, headers=...)`
- Legacy SSE: `mcp.client.sse.sse_client(url, headers=...)`
- Local stdio: `mcp.client.stdio.stdio_client(...)` (optional for this app; the user asked for URLs).

Official DeepEval MCP metrics (from `deepeval.metrics`):

| Metric class | Test case | What it judges |
| --- | --- | --- |
| `MCPUseMetric` | Single-turn `LLMTestCase` | Were suitable MCP primitives chosen and were the arguments correct for the request? Source description: score is the lower of primitive choice and argument correctness. If no calls are recorded, it judges whether using an available primitive would have helped. |
| `MultiTurnMCPUseMetric` | `ConversationalTestCase` | The same usage/argument check across the conversation turns, per user task. |
| `MCPTaskCompletionMetric` | `ConversationalTestCase` | Did the agent satisfy the user's tasks across the conversation? |

Other useful general metrics (not MCP-specific):
- `ToolCorrectnessMetric`: compares `tools_called` with explicit `expected_tools` on an `LLMTestCase`.
- `ArgumentCorrectnessMetric`: judges whether arguments fit the request without references.
- `StepEfficiencyMetric`: requires DeepEval tracing/evals iterator; not planned for v1.

Other facts:
- Metrics accept `threshold` (default 0.5), `model` (LLM judge), `include_reason`, `strict_mode`, `eval_mode` (`llm` default, `hybrid`, `system_one`), and `a_measure`/`measure`.
- For a local app we should call `metric.measure(test_case)` or `await metric.a_measure(test_case)` per case and read `score`, `reason`, `success`, `error`. This avoids CLI/pytest side effects and keeps runs local.
- Confident AI cloud upload is optional. Leave `CONFIDENT_API_KEY` unset for local-only runs.
- LLM judge model: DeepEval defaults to OpenAI. Our `.env` uses `OPENAI_API_KEY` for the OpenAI provider. For OpenRouter or a custom base URL, pass a custom judge model (for example an `OpenAIModel` with `base_url`, or a `DeepEvalBaseLLM` wrapper). v1 should use `LLM_PROVIDER=openai` and add `EVAL_JUDGE_MODEL`; OpenRouter judge support is a small extra wrapper.
- These MCP metrics do **not** measure server speed. There is no DeepEval metric for handshake time, p95 tool latency or protocol compliance. We add those as **direct checks** in the app.

---

## 2. Concept: MCP Eval Bench

**One line:** Connect any MCP URL. Run a suite of real tasks through a real model and the server's real tools. Let DeepEval judge how well the MCP tools were used, and show direct server-health numbers in one report.

### 2.1 Two measurement layers

| Layer | Owner | What it answers |
| --- | --- | --- |
| **Quality (DeepEval)** | DeepEval metrics | Did the agent pick the right primitives and arguments? Did it finish the user's tasks? |
| **Server health (direct)** | Our MCP client | Is the URL reachable? Do initialize, tools/list, resources/list and prompts/list work? Are schemas valid? How fast are calls? How many fail? |

This split keeps the claim honest: DeepEval scores behavior; the app measures server speed and protocol health.

### 2.2 Target input

- Name + MCP URL, for example `http://localhost:8767/mcp` or `https://my-server.example.com/mcp`.
- Transport: auto-detect Streamable HTTP first; fall back to SSE only if needed, or let the user choose. v1: URL field with "Streamable HTTP / SSE" selector, optional headers (stored on backend only, never shown back in full).
- Optional stdio command later; not needed for the "any MCP URL" request.
- Saved in SQLite (`eval-bench.db`, table `targets`; starts empty; excluded from the zip). Removing a target sets `status='inactive'` and keeps all rows. Adding the same URL again reactivates that target and its suites and runs.
- **Probe**: connect, initialize, list tools/resources/prompts, validate input schemas, measure timing. Probe does **not** call tools, so connecting has no side effects.
- Discovery result: tool list with descriptions and schema token size, resource list, prompt list, server info. Keep the raw `mcp.types.Tool` objects for DeepEval.

### 2.3 Test suite

A suite has a target, a name and cases:

- **Single-turn case**: `input`, optional `expected_output`, optional `expected_tools`, optional `expected_resources`/`prompts`.
- **Multi-turn case**: an ordered list of user turns (a scripted conversation). Each user turn gets a reply from the agent; the app runs the whole conversation against one MCP session for that case.
- Metrics can be selected at suite level or per case. Defaults:
  - single-turn: `MCPUseMetric`
  - multi-turn: `MultiTurnMCPUseMetric` + `MCPTaskCompletionMetric`
  - optional: `ToolCorrectnessMetric` when `expected_tools` is set. For a multi-turn case, the app can build an auxiliary `LLMTestCase` from the conversation and the flattened call list; mark it as an extra reference-based check, not an MCP metric.
- **Auto-generate cases** (later phase): use the discovered tool names, descriptions and schemas to ask the LLM for 3–8 draft cases. The user reviews them before running. No case is auto-run without the user pressing Run.
- Saved in SQLite (`eval-bench.db`, tables `suites` and `cases`; starts empty; not shipped). Run reports are saved in table `runs`.

### 2.4 Run loop for one case

1. Open a fresh MCP session for the case (so stateful servers do not leak across cases).
2. Bind the server's real tools to the agent model as function/tool definitions (same tool calling loop for any server).
3. For single-turn:
   - Send user input to the agent.
   - Execute every tool call on the live MCP session with `session.call_tool(name, args)`.
   - Record `{name, args, result, ok, error, latency_ms}` for each call, plus model usage.
   - Continue until the agent gives a final answer or a turn limit is reached.
   - Build `MCPToolCall(name, args, result=CallToolResult)` objects from the recorded calls.
   - Build `LLMTestCase(input, actual_output, mcp_servers=[...], mcp_tools_called=[...])`.
4. For multi-turn:
   - Run scripted user turns one by one in the same session.
   - Record each assistant turn's text and the calls made in that turn.
   - Build `Turn(role="user", content=...)` and `Turn(role="assistant", content=..., mcp_tools_called=[...])`.
   - Build `ConversationalTestCase(turns=..., mcp_servers=[...])`.
5. Run selected DeepEval metrics with `metric.measure(test_case)` or `await metric.a_measure(test_case)`.
6. Store per-case: score, reason, passed (`score >= threshold`), metric details, trace, token/cost, duration, errors.
7. Aggregate the report:
   - overall score = mean of case scores (each case score = mean of its metrics)
   - per-metric averages
   - pass/fail counts
   - server health from probe + all recorded calls (success rate, p50/p95, per-tool latency, errors)
   - agent tokens/cost from provider usage. Judge cost is shown only when we can capture it; otherwise mark it as not available (do not guess).
- Run jobs are async in the backend and stream progress over SSE, like the current app's run events.

### 2.5 Limits and safety

- Real tools can have side effects (create, update, delete, send). Warn the user once on the Run panel: "This will call real MCP tools with sample data."
- v1 uses `eval_mode=llm` with the configured judge model. `hybrid` and `system_one` need Jev and are optional later.
- LLM-as-judge scores depend on the judge model. Every report stores and shows judge model, metric class, eval mode and threshold.
- Multi-turn DeepEval API must be verified against version 4.3.7 before shipping (Phase 0).
- DeepEval does not upload unless a Confident AI key is set. Keep it local-only by default.

---

## 3. Architecture and file plan

```
MCP_Eval_Bench/
  backend/
    app.py          FastAPI: targets, suites, eval jobs, SSE, reports
    config.py       .env settings; reuses v3 provider/model lookup; adds EVAL_JUDGE_MODEL
    targets.py      MCP targets registry, URL connect/probe, primitives, schemas, health checks
    mcp_client.py   official MCP SDK sessions: streamable HTTP / SSE (loopback proxy bypass)
    agent.py        generic agent loop with real MCP tools; single + multi-turn; records trace
    evals.py        DeepEval bridge: MCPServer, MCPToolCall, test cases, metrics, results
    suites.py       suite/test-case storage and validation
    reports.py      run storage, aggregation, Markdown/JSON export
    model_info.py   price/context lookup (carry over from v3)
    textutil.py     token count/text helpers (carry over)
  prototype/
    index.html      Cockpit / Run report / How it works views
    styles.css      copied theme from v3 + eval styles
    app.js          API wiring, SSE, views, case editor, report
  docs/PLAN.md      this plan
  mockups/          static mock screens (this turn)
  requirements.txt  fastapi, uvicorn, mcp, deepeval, langchain-openai/openai, tiktoken, dotenv
  run.bat / run.ps1
  .env.example
  README.md
```

### 3.1 API surface (proposed)

- `GET /api/status` — app version, DeepEval version, provider, agent model, judge model, judge ready/problem, pricing source.
- `GET /api/targets` — saved targets with live status.
- `POST /api/targets` — `{name, url, transport: "http"|"sse", headers?}`; connect + probe; save.
- `POST /api/targets/{id}/probe` — reconnect and refresh primitives/health.
- `DELETE /api/targets/{id}` — remove target.
- `GET /api/targets/{id}/primitives` — tools, resources, prompts, schema tokens, probe timings.
- `GET /api/suites?targetId=...`, `POST /api/suites`, `PUT /api/suites/{id}` — suite/case CRUD.
- `POST /api/suites/{id}/generate` — draft cases from tool schemas (phase 4).
- `POST /api/eval/runs` — `{targetId, suiteId, metrics?, threshold?}`; returns job id.
- `GET /api/eval/runs/{id}` — status + result.
- `GET /api/eval/runs/{id}/events` — SSE: case_started, mcp_call, model_turn, metric_result, case_done, run_end.
- `GET /api/eval/runs/{id}/report.md` / `.json` — export.

### 3.2 DeepEval bridge details

- Use the official `mcp` Python SDK for sessions so we hold real `mcp.types.Tool` objects and `CallToolResult` objects. This matches DeepEval's expected types without conversion guesses.
- Keep raw MCP sessions short-lived per case; close after the run finishes (also on error).
- Build one `MCPServer` per target:
  - `server_name`, `transport` (`streamable-http` or `sse`), `available_tools=[t for t in listed tools]`, optional `available_resources`, `available_prompts`.
- Pass the same tool schemas to the agent LLM, converted to OpenAI function-calling format (name, description, input schema).
- Record only real calls, including failed calls and retries, in order.
- For metrics:
  - instantiate per metric class with `threshold`, `model=judge_model`
  - run `measure`/`a_measure` per case, catch and store metric errors per case (do not fail the whole run for one judge error)
  - store `score`, `reason`, `success`, `error` and the metric class name.
- Judge model:
  - OpenAI provider: configure `OPENAI_API_KEY` in env for DeepEval; pass `EVAL_JUDGE_MODEL` (or `LLM_MODEL` fallback) to metrics.
  - OpenRouter: wrap an `OpenAIModel`/`DeepEvalBaseLLM` with `base_url`; verify in Phase 0.
  - never print keys.

---

## 4. UI mock screens

File: `MCP_Eval_Bench/mockups/index.html` (open in a browser or in the Preview tab). It is one self-contained HTML file built from `mockups/src/` (`theme.css` copied from v3, `eval.css`, `app.js`, `index.template.html`) by `src/build.py`. All data is marked **Mock preview · sample data**. The tabs are, in order: `#cockpit`, `#audit`, `#report` (3 pages). "How it works" is no longer a page: it is a side drawer (`#how` opens it in the mock) from the **How it works** button in the top bar. Review screenshots are in `mockups/review-cockpit.png`, `review-audit.png`, `review-report.png`, `review-learn.png` (the drawer).

**Cockpit page (two columns):** page header with run actions. The left column (about 390 px) holds the work, in this order:
- **Write a prompt (first card):** a text area with "Run this prompt" (one ad-hoc case) and "Save to suite" (joins the suite after review).
- **Evaluation suite:** case rows (title, kind, prompt line, verdict, score), expected tools, and a draft strip for generated cases that wait for human review.
- **Models:** three selectors — host model (runs the agent), judge model (scores DeepEval metrics), case generator (writes draft cases). Options are model profile names: OpenAI, OpenRouter, and Azure OpenAI with deployment name.
- **Latest run:** score, verdict, metric bars, weakest case, calls ok, latency p50/p95, cost. Link to the run report.

The right column is the **Live view**: a tall dark canvas that sticks to the viewport. It has a connect bar (Name + URL), a **circular orchestration ring**: the MCP Eval Bench hub (MCP client, host model, judge model, cases/calls/score) sits in the centre, and one server node per connected server sits on an ellipse around it with curved SVG wires (the selected server's wire is animated). Up to 8 servers sit on the ring; each node shows the server name, tool count and target flag. The separate server list under the ring was removed after review because the ring already shows every server — the selected server's details (URL, counts, probe checks) stay in the call-detail strip and the footer. Below the ring is a call-detail strip for the selected ticker call (server, tool, status, arguments, result). The footer shows probe checks and the latest-call ticker. Clicking a ring node selects that server and highlights its wire; clicking a ticker chip shows that call's detail. A small mock loop pulses the suite target node and prepends calls to the ticker; it does not change the sample scores. On narrow screens the live view comes first and the left column stacks under it. The earlier top-host + vertical-bus view was replaced after review because it did not read as client/server orchestration.

1. **Cockpit** — two columns as above (replaced the earlier three-column cockpit after review).
2. **MCP Audit** — tools, prompts and resources analysis page (see below).
3. **Report** — full run report page:
   - Header with target URL, transport, agent/judge model, export buttons.
   - Score hero: overall gauge + four metric tiles with averages, pass counts and sub-bars.
   - Per-case table with scores, verdicts and tools; clicking a row opens case detail: conversation trace, MCP calls with arguments and results, DeepEval reasons.
   - Findings list, direct server-health card with latency bars and protocol checks, evaluation info/method card.
**MCP Audit page (tab 2)** — tools, prompts and resources analysis page:
   - Header with target, inventory counts (24 tools · 3 resources · 2 prompts), rubric names and export.
   - Overview: readiness gauge (71%), tool counts (11 pass · 8 needs work · 5 fail), repeated-job groups, prompts and resources counts.
   - **The audit standard:** 8 checks with their source — action name; description says what it does; description says when to use it (and when not); limits and side effects; parameters described and tight; output schema; title plus read-only/destructive hints; one job, no overlap. Sources named: MCP spec 2026-07-28, Anthropic "Writing effective tools for AI agents", Claude docs "Define tools", Claude Academy, Claude connector pre-submission checklist, Google MCP integration standards, Claude plugin tool design, AWS prescriptive guidance.
   - **Overlap groups:** three groups of tools that repeat a job (search help content, open a ticket, read one order). Each group shows the tools with score and role (keep / keep + fix / merge), why it is a problem, and the recommended action (merge, remove, or make descriptions name the sibling).
   - **Tool audit table:** one row per tool with score (0–10), result and six check marks (name, description, parameters, output schema, annotations, no overlap). Clicking a row shows the current description, the findings, and the schema/annotation fix on a dark suggestion panel. The mock shows 10 of 24 tools.
   - **Prompts and resources:** description, argument and MIME-type findings with suggested fixes.
   - **Golden sample:** weak vs good description for `get_order` with the reasons, plus source links and an honest-claim note (code checks are deterministic; findings are written by the judge model).
   - Build note: the audit is planned as a new backend phase (probe + deterministic checks + judge pass + suggestions), stored per target. The audit never edits the server; it only reports.
**How it works (side drawer, not a page):** opened from the **How it works** button in the top bar. It slides in from the right over the current page and closes with the X, the backdrop or Escape. Content is plain language for any reader, with no code samples:
   - Solution view lead: what the app does in three plain sentences.
   - The path of one task: four numbered steps (your server, the assistant, the judge, the report).
   - Two things get checked: answer quality (DeepEval MCP metrics) and server health (measured by the app).
   - Tool audit explained in plain words, with a link by name to the MCP Audit page.
   - What it is not, and what you need to run it.

Potential real-build UI differences: case editor modal, target modal with headers/transport, suite picker, live SSE progress states, empty states (no target yet), report history list. The mock covers the happy path with consistent data.

**Suite setup for a new server (no preloads, real data only):** the mock does not have a separate setup page yet. In the planned build the prep flow is:
1. Connect the server (Name + URL) in the live view. Probe runs: initialize, tools/list, resources/list, prompts/list. The app stores the real tools, schemas, resources and prompts of that server. Nothing is preloaded.
2. Open the Evaluation suite card. If the target has no suite yet, the suite starts empty with a "Generate draft cases" button. The case generator model reads the real tool names, descriptions and schemas and writes 3–8 draft cases (single-turn or multi-turn), each with its generating model recorded.
3. Each draft case stays in the draft strip until a human reviews it: edit the prompt, expected output and expected tools, accept it into the suite, or delete it. Drafts never run on their own.
4. Press Run. Each case opens a fresh MCP session, runs the real tools, and DeepEval scores the result. A human can also write a prompt by hand in the first card and save it to the suite (it also waits for review).
An explicit "Prepare suite" step (probe summary -> generated drafts -> review) is a possible addition to the UI; see Open decisions.

---

## 5. Build phases

**Phase 0 — verify DeepEval API (small spike)**
- New venv; install `deepeval==4.3.7` (or current), `mcp`, OpenAI SDK, FastAPI.
- Connect to a local MCP server with `mcp` SDK; list tools.
- Build a single-turn case, run `MCPUseMetric`; check score/reason/success.
- Build a multi-turn case, run `MultiTurnMCPUseMetric` and `MCPTaskCompletionMetric`; confirm Turn structure.
- Confirm local run does not upload (no Confident key); confirm judge model config for OpenAI and OpenRouter.
- Write down any API differences before building the backend.

**Phase 1 — target + probe**
- Target storage, URL connect (Streamable HTTP, SSE), headers, loopback proxy bypass.
- Probe: initialize, tools/list, resources/list, prompts/list, schema validation, timings.
- UI: left rail + target modal + empty state.

**Phase 2 — single-turn evaluation**
- Suite storage (single-turn), generic agent host loop, real MCP call recording, turn/timeout guards.
- DeepEval bridge for `MCPUseMetric` and optional `ToolCorrectnessMetric`.
- Eval job runner with SSE, live trace lane, judge lane.
- Report page for single-turn runs.

**Phase 3 — multi-turn**
- Multi-turn suite cases, one session per case, per-turn trace.
- `MultiTurnMCPUseMetric`, `MCPTaskCompletionMetric`; multi-turn report detail.

**Phase 4 — polish**
- MCP Audit page: deterministic description/schema/annotation checks on the probe result, overlap detection (name/description/parameter similarity), judge-written findings and rewrites, export.
- Auto-generate draft cases from discovered tools.
- Export Markdown/JSON, saved run history, compare two runs (same suite).
- Per-tool latency table, error list, cost breakdown (only real data).
- README, `.env.example`, `run.bat` / `run.ps1`, zip.

**Phase 5 — hardening**
- No server-specific code or prompts anywhere.
- URL normalization, auth headers redaction, timeouts, cancellation, retries only for probe, loop/turn limits.
- Empty/error states: unreachable URL, no tools, judge key missing, DeepEval metric error, code-mode-free.
- Verify package excludes `.env`, `eval-bench.db` (and old JSON data files), `.venv`, `__pycache__`.

---

## 6. Decisions from the mock review

- **Layout**: two columns. Left = work (cases, prompt box, models, latest run). Right = live view.
- **Custom prompt**: the prompt box runs one ad-hoc case. A saved prompt joins the suite only after review.
- **Auto-generated cases**: the generator model writes cases as **drafts**. Drafts do not run. A human must edit/approve (or remove) them before they join the suite. Each case stores which model generated it.
- **Model choice**: each run picks a **host model**, a **judge model**, and a **case generator**. All three choose from named **model profiles** (provider, base URL, model name, API key kept on the server).
- **Provider profiles**: OpenAI and OpenRouter in the first build. Azure OpenAI needs endpoint, deployment name, and API version in the profile; it uses the same OpenAI-style API shape, so the host and judge code does not change. The profile model is planned now so Azure can be added later without code changes.
- **Live view**: must stay useful with many servers (rows scroll, active server row pulses, ticker + call detail per call).

## 7. Open decisions for the user

1. **App name**: decided as `MCP Eval Bench`.
2. **v1 scope**: single-turn + multi-turn both in first build (recommended), or single-turn first?
3. **Auto-generate cases**: include in first build or later?
4. **Transport**: URL-only (Streamable HTTP + SSE) or also stdio command like current app?
5. **Azure OpenAI**: include the profile and adapter in the first build, or add it after v1?

Defaults: name `MCP Eval Bench`; build single-turn first then multi-turn in the same version; auto-generate drafts in the first build; URL-only, with optional stdio later; Azure profile fields in the data model now, adapter after v1.
