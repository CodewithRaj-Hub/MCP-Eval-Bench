"""SQLite store for targets, suites, cases and eval runs (local file, not shipped).

Targets are never hard-deleted. "Remove" marks a target inactive and keeps its
suites, cases and runs. When the same server URL connects again, the same target
row becomes active again, so its saved evals come back with it.
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

ROOT = Path(__file__).resolve().parents[1]
# Runtime data stays in DATA_DIR. Default: package root. The npm launcher sets EVAL_DATA_DIR.
DATA_DIR = Path(os.environ.get("EVAL_DATA_DIR") or ROOT)
DB_PATH = Path(os.environ.get("EVAL_DB_PATH") or (DATA_DIR / "eval-bench.db"))
_LOCK = threading.RLock()
_READY = False

SCHEMA = """
CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  url_key TEXT NOT NULL UNIQUE,
  transport TEXT NOT NULL DEFAULT 'http',
  headers TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  probe TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  removed_at TEXT
);
CREATE TABLE IF NOT EXISTS suites (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES targets(id),
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'server',
  target_ids TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL REFERENCES suites(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  kind TEXT,
  prompt TEXT,
  turns TEXT,
  expected_output TEXT,
  expected_tools TEXT,
  status TEXT,
  generated_by TEXT,
  created_at TEXT,
  last_score REAL,
  last_verdict TEXT,
  last_run_id TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  target_id TEXT,
  suite_id TEXT,
  created_at TEXT,
  finished_at TEXT,
  status TEXT,
  report TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_suites_target ON suites(target_id);
CREATE INDEX IF NOT EXISTS idx_cases_suite ON cases(suite_id);
CREATE INDEX IF NOT EXISTS idx_runs_target ON runs(target_id);
"""


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _connect() -> sqlite3.Connection:
    con = sqlite3.connect(str(DB_PATH), timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    return con


def _run(fn):
    global _READY
    init_db()
    with _LOCK:
        try:
            with closing(_connect()) as con, con:
                return fn(con)
        except sqlite3.OperationalError as exc:
            # The DB file can be removed or emptied while the app runs. Rebuild the schema once.
            if "no such table" not in str(exc):
                raise
            _READY = False
            init_db()
            with closing(_connect()) as con, con:
                return fn(con)


def _dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False)


def _loads(value, default):
    if value is None or value == "":
        return default
    try:
        return json.loads(value)
    except Exception:
        return default


def normalize_url(url: str) -> str:
    """Stable key for a server URL: lower host, no default port, no trailing slash."""
    raw = (url or "").strip()
    try:
        p = urlsplit(raw)
        scheme = p.scheme.lower()
        host = (p.hostname or "").lower()
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        port = p.port
        if port and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
            host = f"{host}:{port}"
        return urlunsplit((scheme, host, p.path.rstrip("/"), p.query, ""))
    except Exception:
        return raw.rstrip("/")


# ---------- targets ----------

def _target(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "url": row["url"],
        "transport": row["transport"],
        "headers": _loads(row["headers"], {}) or {},
        "status": row["status"] or "active",
        "probe": _loads(row["probe"], {}) or {},
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "removedAt": row["removed_at"],
    }


def list_targets(include_inactive: bool = False) -> list[dict]:
    def fn(con):
        sql = "SELECT * FROM targets"
        if not include_inactive:
            sql += " WHERE status='active'"
        sql += " ORDER BY created_at, id"
        return [_target(r) for r in con.execute(sql)]

    return _run(fn)


def get_target(tid: str) -> dict | None:
    def fn(con):
        row = con.execute("SELECT * FROM targets WHERE id=?", (tid,)).fetchone()
        return _target(row) if row else None

    return _run(fn)


def find_target_by_url(url: str) -> dict | None:
    key = normalize_url(url)

    def fn(con):
        row = con.execute("SELECT * FROM targets WHERE url_key=?", (key,)).fetchone()
        return _target(row) if row else None

    return _run(fn)


def save_target(t: dict) -> None:
    now = _now()

    def fn(con):
        con.execute(
            """
            INSERT INTO targets (id, name, url, url_key, transport, headers, status, probe, created_at, updated_at, removed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name=excluded.name,
              url=excluded.url,
              url_key=excluded.url_key,
              transport=excluded.transport,
              headers=excluded.headers,
              status=excluded.status,
              probe=excluded.probe,
              updated_at=excluded.updated_at,
              removed_at=excluded.removed_at
            """,
            (
                t["id"],
                t["name"],
                t["url"],
                normalize_url(t["url"]),
                t.get("transport") or "http",
                _dumps(t.get("headers") or {}),
                t.get("status") or "active",
                _dumps(t.get("probe") or {}),
                t.get("createdAt") or now,
                t.get("updatedAt") or now,
                t.get("removedAt"),
            ),
        )

    _run(fn)


def deactivate_target(tid: str) -> None:
    now = _now()

    def fn(con):
        con.execute(
            "UPDATE targets SET status='inactive', removed_at=?, updated_at=? WHERE id=?",
            (now, now, tid),
        )

    _run(fn)


# ---------- suites and cases ----------

def _case(row: sqlite3.Row) -> dict:
    out = {
        "id": row["id"],
        "title": row["title"] or "",
        "kind": row["kind"] or "single",
        "prompt": row["prompt"] or "",
        "turns": _loads(row["turns"], []) or [],
        "expected_output": row["expected_output"] or "",
        "expected_tools": _loads(row["expected_tools"], []) or [],
        "status": row["status"] or "draft",
        "generatedBy": row["generated_by"] or "",
        "createdAt": row["created_at"] or "",
    }
    if row["last_run_id"] is not None or row["last_score"] is not None or row["last_verdict"] is not None:
        out["lastScore"] = row["last_score"]
        out["lastVerdict"] = row["last_verdict"]
        out["lastRunId"] = row["last_run_id"]
    return out


def _suite(con: sqlite3.Connection, row: sqlite3.Row) -> dict:
    cases = [
        _case(r)
        for r in con.execute("SELECT * FROM cases WHERE suite_id=? ORDER BY position, rowid", (row["id"],))
    ]
    scope = "fleet" if (row["scope"] if "scope" in row.keys() else None) == "fleet" else "server"
    ids = _loads(row["target_ids"] if "target_ids" in row.keys() else None, None)
    if not isinstance(ids, list) or not ids:
        ids = [row["target_id"]] if row["target_id"] else []
    return {
        "id": row["id"],
        "targetId": row["target_id"],
        "targetIds": [str(x) for x in ids if x],
        "scope": scope,
        "name": row["name"],
        "createdAt": row["created_at"],
        "cases": cases,
    }


def list_suites(target_id: str | None = None) -> list[dict]:
    def fn(con):
        rows = con.execute("SELECT * FROM suites ORDER BY created_at, id").fetchall()
        out = [_suite(con, r) for r in rows]
        if target_id:
            out = [s for s in out if target_id in (s.get("targetIds") or [])]
        return out

    return _run(fn)


def get_suite(sid: str) -> dict | None:
    def fn(con):
        row = con.execute("SELECT * FROM suites WHERE id=?", (sid,)).fetchone()
        return _suite(con, row) if row else None

    return _run(fn)


def add_suite(s: dict) -> None:
    now = _now()

    def fn(con):
        ids = s.get("targetIds") or ([s["targetId"]] if s.get("targetId") else [])
        con.execute(
            "INSERT INTO suites (id, target_id, name, scope, target_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                s["id"], s["targetId"], s.get("name") or "New suite",
                "fleet" if s.get("scope") == "fleet" else "server",
                _dumps(ids), s.get("createdAt") or now, now,
            ),
        )

    _run(fn)


def update_suite_name(sid: str, name: str) -> bool:
    def fn(con):
        cur = con.execute("UPDATE suites SET name=?, updated_at=? WHERE id=?", (name, _now(), sid))
        return cur.rowcount > 0

    return _run(fn)


def update_suite_targets(sid: str, target_ids: list[str]) -> bool:
    def fn(con):
        row = con.execute("SELECT target_id FROM suites WHERE id=?", (sid,)).fetchone()
        if not row:
            return False
        anchor = target_ids[0] if target_ids else row["target_id"]
        cur = con.execute(
            "UPDATE suites SET target_id=?, target_ids=?, updated_at=? WHERE id=?",
            (anchor, _dumps(target_ids), _now(), sid),
        )
        return cur.rowcount > 0

    return _run(fn)


def delete_suite(sid: str) -> None:
    def fn(con):
        con.execute("DELETE FROM cases WHERE suite_id=?", (sid,))
        con.execute("DELETE FROM suites WHERE id=?", (sid,))

    _run(fn)


def add_case(sid: str, case: dict) -> bool:
    now = _now()

    def fn(con):
        row = con.execute("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM cases WHERE suite_id=?", (sid,)).fetchone()
        cur = con.execute(
            """
            INSERT INTO cases (id, suite_id, position, title, kind, prompt, turns, expected_output,
                               expected_tools, status, generated_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                case["id"], sid, int(row["p"] if row else 0), case.get("title") or "",
                case.get("kind") or "single", case.get("prompt") or "",
                _dumps(case.get("turns") or []), case.get("expected_output") or "",
                _dumps(case.get("expected_tools") or []), case.get("status") or "draft",
                case.get("generatedBy") or "", case.get("createdAt") or now,
            ),
        )
        return cur.rowcount > 0

    return _run(fn)


def update_case(sid: str, case: dict) -> bool:
    def fn(con):
        cur = con.execute(
            """
            UPDATE cases SET
              title=?, kind=?, prompt=?, turns=?, expected_output=?, expected_tools=?,
              status=?, generated_by=?
            WHERE suite_id=? AND id=?
            """,
            (
                case.get("title") or "", case.get("kind") or "single", case.get("prompt") or "",
                _dumps(case.get("turns") or []), case.get("expected_output") or "",
                _dumps(case.get("expected_tools") or []), case.get("status") or "draft",
                case.get("generatedBy") or "", sid, case["id"],
            ),
        )
        return cur.rowcount > 0

    return _run(fn)


def delete_case(sid: str, cid: str) -> None:
    def fn(con):
        con.execute("DELETE FROM cases WHERE suite_id=? AND id=?", (sid, cid))

    _run(fn)


def set_case_result(sid: str | None, cid: str, score, verdict: str | None, run_id: str | None) -> None:
    if not sid:
        return

    def fn(con):
        con.execute(
            "UPDATE cases SET last_score=?, last_verdict=?, last_run_id=? WHERE suite_id=? AND id=?",
            (score, verdict, run_id, sid, cid),
        )

    _run(fn)


# ---------- runs (full eval reports) ----------

def save_run(report: dict) -> None:
    def fn(con):
        con.execute(
            """
            INSERT INTO runs (id, target_id, suite_id, created_at, finished_at, status, report)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              target_id=excluded.target_id, suite_id=excluded.suite_id,
              created_at=excluded.created_at, finished_at=excluded.finished_at,
              status=excluded.status, report=excluded.report
            """,
            (
                report["id"],
                report.get("targetId"),
                report.get("suiteId"),
                report.get("createdAt"),
                report.get("finishedAt"),
                report.get("status") or "done",
                _dumps(report),
            ),
        )

    _run(fn)


def _report_rows(target_id: str | None = None) -> list[dict]:
    def fn(con):
        if target_id:
            rows = con.execute("SELECT report FROM runs WHERE target_id=?", (target_id,)).fetchall()
        else:
            rows = con.execute("SELECT report FROM runs").fetchall()
        return [_loads(r["report"], None) for r in rows]

    items = [r for r in _run(fn) if r]
    return sorted(items, key=lambda r: r.get("finishedAt") or r.get("createdAt") or "", reverse=True)


def list_runs(target_id: str | None = None) -> list[dict]:
    return _report_rows(target_id)


def get_report(rid: str) -> dict | None:
    def fn(con):
        row = con.execute("SELECT report FROM runs WHERE id=?", (rid,)).fetchone()
        return _loads(row["report"], None) if row else None

    return _run(fn)


# ---------- one-time import of old JSON files ----------

def _migrate_json(con: sqlite3.Connection) -> None:
    """Import old mcp-targets.json / eval-suites.json / eval-runs.json once, into an empty DB."""
    if con.execute("SELECT COUNT(*) AS n FROM targets").fetchone()["n"]:
        return
    try:
        targets = _loads((DATA_DIR / "mcp-targets.json").read_text(encoding="utf-8"), []) if (DATA_DIR / "mcp-targets.json").exists() else []
    except Exception:
        targets = []
    for t in targets if isinstance(targets, list) else []:
        if not isinstance(t, dict) or not t.get("id") or not t.get("url"):
            continue
        try:
            con.execute(
                "INSERT OR IGNORE INTO targets (id, name, url, url_key, transport, headers, status, probe, created_at, updated_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)",
                (
                    t["id"], t.get("name") or t["url"], t["url"], normalize_url(t["url"]),
                    t.get("transport") or "http", _dumps(t.get("headers") or {}),
                    _dumps(t.get("probe") or {}), t.get("createdAt") or _now(), t.get("createdAt") or _now(),
                ),
            )
        except Exception:
            continue
    known = {r["id"] for r in con.execute("SELECT id FROM targets")}
    try:
        suites = _loads((DATA_DIR / "eval-suites.json").read_text(encoding="utf-8"), []) if (DATA_DIR / "eval-suites.json").exists() else []
    except Exception:
        suites = []
    for s in suites if isinstance(suites, list) else []:
        if not isinstance(s, dict) or s.get("targetId") not in known:
            continue
        con.execute(
            "INSERT OR IGNORE INTO suites (id, target_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (s["id"], s["targetId"], s.get("name") or "New suite", s.get("createdAt") or _now(), _now()),
        )
        for i, c in enumerate(s.get("cases") or []):
            if not isinstance(c, dict) or not c.get("id"):
                continue
            con.execute(
                """
                INSERT OR IGNORE INTO cases (id, suite_id, position, title, kind, prompt, turns, expected_output,
                    expected_tools, status, generated_by, created_at, last_score, last_verdict, last_run_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    c["id"], s["id"], i, c.get("title") or "", c.get("kind") or "single", c.get("prompt") or "",
                    _dumps(c.get("turns") or []), c.get("expected_output") or "", _dumps(c.get("expected_tools") or []),
                    c.get("status") or "draft", c.get("generatedBy") or "", c.get("createdAt") or _now(),
                    c.get("lastScore"), c.get("lastVerdict"), c.get("lastRunId"),
                ),
            )
    try:
        runs = _loads((DATA_DIR / "eval-runs.json").read_text(encoding="utf-8"), []) if (DATA_DIR / "eval-runs.json").exists() else []
    except Exception:
        runs = []
    for r in runs if isinstance(runs, list) else []:
        if not isinstance(r, dict) or not r.get("id"):
            continue
        con.execute(
            "INSERT OR IGNORE INTO runs (id, target_id, suite_id, created_at, finished_at, status, report) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (r["id"], r.get("targetId"), r.get("suiteId"), r.get("createdAt"), r.get("finishedAt"), r.get("status") or "done", _dumps(r)),
        )


def init_db() -> None:
    global _READY
    with _LOCK:
        if _READY:
            return
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        with closing(_connect()) as con:
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript(SCHEMA)
            _migrate_columns(con)
            _migrate_json(con)
            con.commit()
        _READY = True


def _migrate_columns(con: sqlite3.Connection) -> None:
    cols = {r["name"] for r in con.execute("PRAGMA table_info(suites)")}
    if "scope" not in cols:
        con.execute("ALTER TABLE suites ADD COLUMN scope TEXT NOT NULL DEFAULT 'server'")
    if "target_ids" not in cols:
        con.execute("ALTER TABLE suites ADD COLUMN target_ids TEXT")
