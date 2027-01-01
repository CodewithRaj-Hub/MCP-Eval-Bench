<div align="center">

<img src="prototype/favicon.svg" alt="MCP Eval Bench" width="76">

<h1>MCP Eval Bench</h1>

<p><strong>Test any MCP server the way a real assistant uses it.</strong></p>

<p>Connect one URL, or several. A real model runs real tasks with the server's real tools.<br>
You get three separate answers: how well the tools were used, how healthy the server is,<br>
and how clear the tool design is.</p>

<p><code>Local only</code> · <code>FastAPI</code> · <code>MCP SDK</code> · <code>DeepEval</code> · <code>one SQLite file</code></p>


</div>

---

## Watch the demo

A 1 min 10 s launch video with voiceover and motion graphics. Connect two MCP servers, generate and review cases,
run the suite, read the report, call tools by hand, audit the tools, and check the model
roles.

<p align="center">
  <a href="demo/MCP_Eval_Bench_Demo.mp4" title="Play the demo video">
    <img src="demo/demo-poster.jpg" alt="Play the MCP Eval Bench demo video (1 min 10 s)" width="760">
  </a>
</p>

<p align="center">
  <a href="demo/MCP_Eval_Bench_Demo.mp4"><b>▶ Play the demo video</b></a> · 1080p · with voiceover · 20 MB<br>
  <a href="https://codewithraj-hub.github.io/MCP-Eval-Bench/#demo">Play it inline in the field guide</a>
</p>

GitHub does not play a local video inside a README. Click the picture to open the MP4,
or open the field guide to watch it on the page.

## What it answers

| Question | Measured by | What you see |
| --- | --- | --- |
| Did the assistant use the server well? | DeepEval MCP metrics with a judge model | Score 0–1 per case, written reason, pass or fail |
| Is the server fast and healthy? | Direct numbers from the same run | Call success, errors, latency p50 and p95, probe timings |
| Are the tool descriptions clear enough to choose? | MCP Audit, fixed code rules | Readiness score, 8 checks per tool, overlap groups, fixes |

The three claims stay separate. An LLM judge never decides server speed, and a code rule
never scores answer quality.

## Quick start

**npm:** Node 18 or newer and Python 3.11 or newer are required.

```bash
npx mcp-eval-bench --host 127.0.0.1 --port 8011
```

The first run creates a private Python environment in the user data folder and installs the
requirements. The app reads and writes `.env`, `providers.json` and `eval-bench.db` in the same
folder. The default user data folder is `%LOCALAPPDATA%\mcp-eval-bench` on Windows,
`~/Library/Application Support/mcp-eval-bench` on macOS, and `~/.local/share/mcp-eval-bench` on
Linux. Use `--data-dir DIR` to pick another folder. Flags beat the `HOST` and `PORT` environment
variables, which beat the defaults (`127.0.0.1`, `8011`).

**Windows:** double-click `run.bat` (or run `run.ps1`). The first run creates `.venv`, installs
requirements, copies `.env.example` to `.env` if needed, and starts the app.

**macOS or Linux:**

```bash
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
python -m uvicorn backend.app:app --host 127.0.0.1 --port 8011
```

Python 3.11 or newer is required. Then:

1. Open <http://127.0.0.1:8011>. The app starts without API keys.
2. Click the model chip at the top right (**Models**) and add a key for OpenAI, OpenRouter,
   Azure OpenAI or your own OpenAI-compatible endpoint. Pick a model for the host, judge
   and case generator.
3. Add an MCP server URL (Streamable HTTP or SSE). **Probe** reads its tools, resources and
   prompts. A probe never calls a tool.
4. In **Cockpit**, type a prompt and run it now, or save it to a draft, accept it into the
   suite, or press **Auto-generate cases** to draft cases from the real tool schemas.
5. Read the **Report**. Open **MCP Audit** for tool design findings and suggested fixes.

Tools can change real data. Use test data, and review drafts before you run them.

## The app

<table>
<tr>
<td width="50%"><img src="docs/proof/report.png" alt="Report page: overall score, metric cards, cases and verdicts, judge reasons and server health"></td>
<td width="50%"><img src="docs/proof/audit.png" alt="MCP Audit page: readiness score, eight audit checks and overlap groups"></td>
</tr>
<tr>
<td><sub><b>Report</b>: overall score, per-case reasons, tool calls and server health.</sub></td>
<td><sub><b>MCP Audit</b>: readiness score, check findings and overlap groups.</sub></td>
</tr>
</table>

- **Cockpit:** prompt card, latest run card, evaluation suite with draft review, and a live
  flow map. The hub card sits on the left; each connected server has a lane on the right.
  During a run, the active lane shows the called tool, status and latency.
- **Tool workbench:** call one tool directly on a server with a form built from its schema.
  No agent and no judge.
- **MCP Audit:** audit every connected server together or one at a time.
- **Report:** overall score, per-metric averages, per-case verdicts, judge reasons, tool
  calls with arguments and results, findings, and server health. Export as Markdown or JSON.
- **How it works:** a plain-language drawer in the top bar.

## How a run works

```mermaid
flowchart LR
    S["MCP server URL"] -->|"probe: tools, resources, prompts"| DB[("eval-bench.db")]
    DB --> SUITE["Suite and cases"]
    DB --> AUDIT["MCP Audit rules"]
    SUITE --> RUN["Run"]
    RUN --> HOST["Host model calls real tools"]
    HOST -->|"tool calls: server, args, result, ms"| JUDGE["DeepEval judge metrics"]
    HOST --> HEALTH["Server health: success, p50, p95"]
    JUDGE --> REPORT["Report: score, reasons, verdicts"]
    HEALTH --> REPORT
    AUDIT --> FIND["Findings with suggested fixes"]
```

The key fact: DeepEval does not connect to MCP servers. It judges a trajectory. MCP Eval
Bench is the MCP client. It connects, runs the agent, records every real tool call, and
then turns that run into DeepEval test cases.

- Single-turn cases run `MCPUseMetric`. Multi-turn cases run `MultiTurnMCPUseMetric` and
  `MCPTaskCompletionMetric`.
- Eval mode is `llm`. The pass mark defaults to `0.50` (`EVAL_THRESHOLD`).
- One case score is the mean of its metric scores. The overall score is the mean of all
  case scores. A case passes when every metric on it reaches the pass mark.
- Progress streams to the browser over Server-Sent Events. Every report is saved in SQLite.

## MCP Audit

Each tool starts at 10.0. The eight weights add up to 10.0, so a tool that misses every
check scores 0.0.

| Check | Weight | Passes when |
| --- | --- | --- |
| Clear action name | 1.5 | Action verb in `snake_case`, 3–64 characters |
| What it does | 1.5 | Description says what the tool does and returns |
| When to use it | 1.0 | Description names the situation, or a sibling tool to avoid |
| Limits and side effects | 1.0 | Description or hints say what changes and what cannot be undone |
| Parameters | 1.5 | Every property has a description or title; required names are valid |
| Output schema | 1.0 | `outputSchema` is set, or the description states the return shape |
| Title and hints | 1.0 | A title plus `readOnlyHint` or `destructiveHint` |
| One job, no overlap | 1.5 | No other tool in the same server does the same job; overlap removes 1.5 from each tool in the group |

Verdicts: **pass** ≥ 7.5, **needs work** ≥ 5.5, **fail** < 5.5. Readiness is the mean tool
score times 10. Prompts and resources have their own simple checks.

The audit is repeatable: same probe data in, same score out. It never edits your server.
Every finding comes with a suggested fix, and overlap groups get a keep-or-merge advice.

## Several servers at once

- The **Evaluation suite** card shows one chip per connected server plus **All servers**.
- A fleet run gives the host the tools of every server (`ServerName__tool`). Each call
  routes to the right server, and DeepEval gets all servers together.
- Reports label each call with its server. The Audit page labels each tool, prompt,
  resource and overlap group with its server; overlap detection stays inside one server.
- **Remove server** keeps all data. Connect the same URL again and the old suites, cases
  and reports come back.

## Models and keys

Profile ids are `openai`, `openrouter`, `azure`, plus any provider you add. Roles are host
(agent), judge (DeepEval) and generator (draft cases). Set defaults in `.env` or change
them on the **Models** page; changes save to `.env` at once.

| Provider | Settings |
| --- | --- |
| OpenAI | `OPENAI_API_KEY`, `OPENAI_MODEL`, optional `OPENAI_BASE_URL` |
| OpenRouter | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_BASE_URL` |
| Azure OpenAI | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION`, `AZURE_API_KEY` |
| Custom | Add any OpenAI-compatible endpoint on the Models page; saved in `providers.json`, key in `.env` |

- **Azure:** requests use `{endpoint}/api/openai/deployments/{deployment}/chat/completions?api-version={version}`
  with `Authorization: Bearer <key>`. Azure calls the deployment name, not the model name.
  Extra deployments go in `AZURE_OPENAI_MODELS`. Write `deployment@api-version` to use a
  different API version for that deployment (for example `other-deployment@2024-02-15-preview`).
- **Roles:** `EVAL_HOST_PROFILE`, `EVAL_JUDGE_PROFILE`, `EVAL_GENERATOR_PROFILE`, with
  optional `EVAL_HOST_MODEL`, `EVAL_JUDGE_MODEL`, `EVAL_GENERATOR_MODEL` overrides.
- **Keys** stay in `.env` on the server. They are write-only from the browser and are never
  returned by `/api/status` or `/api/models`.
- All variables are listed in [`.env.example`](.env.example). Put real host names,
  deployment names and keys only in `.env`. Never commit `.env`.

## Local only and data

- Everything runs on your computer: one FastAPI process at `127.0.0.1:8011`, static UI
  files, and `eval-bench.db` (SQLite). No hosted service, no build step, no telemetry.
- **No cloud upload.** `backend/__init__.py` turns DeepEval telemetry off and removes any
  `CONFIDENT_API_KEY` from the process before DeepEval loads. Outbound requests go only to
  the model endpoint you configure and to your MCP server URLs.
- **No preloads.** Targets and suites start empty. Tables: `targets`, `suites`, `cases`,
  `runs`. Set `EVAL_DB_PATH` to use another SQLite file.
- **Remove is a soft delete.** `DELETE /api/targets/{id}` marks the target inactive and
  keeps its suites, cases and reports. Reconnecting the same URL restores them.
- Old JSON files (`mcp-targets.json`, `eval-suites.json`, `eval-runs.json`) are imported
  once, into an empty database.

## Architecture

```mermaid
flowchart TB
    subgraph LOCAL["Your computer"]
        UI["Browser console: Cockpit, MCP Audit, Report, Models"]
        API["FastAPI backend: port 8011"]
        SQL[("SQLite: eval-bench.db")]
        CFG[".env and providers.json"]
        UI --> API
        API --> SQL
        API --> CFG
    end
    API -->|"MCP over Streamable HTTP or SSE"| MCP["MCP servers"]
    API -->|"chat completions"| LLM["Model endpoint: OpenAI, OpenRouter, Azure, custom"]
```

Full diagrams: [High-level design](docs/diagrams/high-level-design.html) ·
[Application architecture](docs/diagrams/architecture.html) ·
[Field guide](index.html) (one self-contained page, also the GitHub Pages site).

| Backend file | Role |
| --- | --- |
| `app.py` | FastAPI app, routes, static UI, SSE progress |
| `config.py` | `.env` settings, model profiles, roles, limits |
| `models.py` | OpenAI-compatible client for all providers |
| `mcp_client.py` | MCP SDK sessions (Streamable HTTP, SSE); probe |
| `agent.py` | Generic agent loop with real MCP tools; single and multi-turn |
| `evals.py` | DeepEval bridge: judge wrapper, test cases, MCP metrics |
| `targets.py` | Saved servers, probe and re-probe |
| `suites.py` | Suites, cases, drafts, case generation |
| `audit.py` | Rule-based MCP Audit checks and overlap detection |
| `runner.py` | Eval jobs, events, aggregation, saved reports |
| `reports.py` | Markdown export |
| `storage.py` | SQLite store (targets, suites, cases, runs) |

## API

| Area | Routes |
| --- | --- |
| Status and models | `GET /api/status`, `GET /api/models` |
| Model settings | `POST /api/settings/roles`, `POST /api/settings/profiles/{pid}`, `POST /api/settings/providers`, `DELETE /api/settings/providers/{pid}` |
| Servers | `GET/POST /api/targets`, `POST /api/targets/{tid}/probe`, `POST /api/targets/{tid}/tools/call`, `DELETE /api/targets/{tid}` |
| Audit | `GET/POST /api/audit`, `GET/POST /api/targets/{tid}/audit` |
| Suites and cases | `GET/POST /api/suites`, `PUT/DELETE /api/suites/{sid}`, `POST /api/suites/{sid}/generate`, `POST /api/suites/{sid}/cases`, `PUT/DELETE /api/suites/{sid}/cases/{cid}` |
| Runs and reports | `POST/GET /api/eval/runs`, `GET /api/eval/runs/{rid}`, `GET /api/eval/runs/{rid}/events`, `GET /api/eval/runs/{rid}/report.json`, `GET /api/eval/runs/{rid}/report.md` |

The UI is served from `prototype/` at `/`. Asset links carry a version query string and are
served with `Cache-Control: no-store`.

## It works if…

- The app opens at <http://127.0.0.1:8011> with an empty database and no keys.
- Adding an MCP URL and pressing **Probe** lists real tools, resources and prompts, and no
  tool is called.
- A prompt run shows each call in the live view (`server · tool · ok/failed · ms`) and a
  score in the Report.
- A clean tool scores 10.0 in MCP Audit, and each missed check lowers the score by its
  weight.

## Limits and current proof

- Audit scores come from code rules. DeepEval scores are written by the judge model, so the
  judge, eval mode and pass mark are shown on every report.
- Cost in dollars is not shown. Token counts come from real provider usage.
- The screenshots and report in `docs/proof` come from a local MCP server
  (`localhost:8767/mcp`) with a stub model. Real provider runs depend on your keys.
- The field guide page loads fonts from Google Fonts. The app itself makes no request
  except to your model endpoint and your MCP servers.

## Repository layout

```text
backend/        FastAPI app, MCP client, agent, DeepEval bridge, audit, SQLite store
prototype/      App UI (index.html, app.js, theme.css, eval.css, extra.css, icons)
docs/
  PLAN.md       Research, concept, decisions
  diagrams/     High-level design and layer diagram (HTML + SVG)
  proof/        Real app screenshots and proof report
mockups/        Early concept screens
demo/           Demo video (1080p MP4) and poster image
index.html      Interactive field guide (GitHub Pages root)
run.bat/.ps1    Windows launchers
LICENSE         MIT license
.env.example    Settings template
requirements.txt
```

## License

MIT. See [LICENSE](LICENSE).

## Developer checks

```bash
# Backend syntax
.venv/Scripts/python.exe -m compileall -q backend

# UI script syntax
node --check prototype/app.js
```

- Start manually: `.venv/Scripts/python.exe -m uvicorn backend.app:app --host 127.0.0.1 --port 8011`
- Field guide preview: serve the repo root (for example `python -m http.server 8020`) and
  open `http://127.0.0.1:8020/index.html`.
- No commit hooks, build step or test framework are set up in this repository.
