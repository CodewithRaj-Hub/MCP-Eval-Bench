#!/usr/bin/env node
// MCP Eval Bench launcher: finds Python, prepares a private virtual environment
// once, then starts the bundled FastAPI server with the given host and port.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8011;
const MIN_PY = 311; // Python 3.11

// Per-user data folder: Local AppData on Windows, Application Support on macOS,
// XDG data folder on Linux. All local files stay in this one folder.
function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "mcp-eval-bench");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "mcp-eval-bench");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "mcp-eval-bench");
}

function usage() {
  console.log(`MCP Eval Bench ${PKG.version}

Usage:
  mcp-eval-bench [--host HOST] [--port PORT] [--data-dir DIR]

Options:
  --host HOST       Bind host. Default: 127.0.0.1 (or the HOST env var).
  --port PORT       Bind port. Default: 8011 (or the PORT env var).
  --data-dir DIR    Folder for .env, providers.json and the database.
                    Default: user data folder (LocalAppData) or EVAL_DATA_DIR.
  -h, --help        Show this help.
  -V, --version     Show the version.

Examples:
  npx mcp-eval-bench --host 127.0.0.1 --port 8011
  npx mcp-eval-bench --host 0.0.0.0 --port 9000
`);
}

function fail(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    host: process.env.HOST || DEFAULT_HOST,
    port: process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT,
    dataDir: process.env.EVAL_DATA_DIR || defaultDataDir(),
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    let arg = raw;
    let inline = null;
    if (raw.startsWith("--") && raw.includes("=")) {
      inline = raw.slice(raw.indexOf("=") + 1);
      arg = raw.slice(0, raw.indexOf("="));
    }
    const value = () => {
      if (inline !== null) return inline;
      if (i + 1 >= argv.length) fail(`${arg} needs a value. Run with --help for usage.`);
      return argv[++i];
    };
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else if (arg === "-V" || arg === "--version") {
      console.log(PKG.version);
      process.exit(0);
    } else if (arg === "--host") {
      opts.host = value();
      if (!opts.host) fail("--host cannot be empty.");
    } else if (arg === "--port") {
      const port = Number(value());
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail("--port must be a number from 1 to 65535.");
      opts.port = port;
    } else if (arg === "--data-dir") {
      opts.dataDir = value();
      if (!opts.dataDir) fail("--data-dir cannot be empty.");
    } else {
      fail(`Unknown option: ${raw}. Run with --help for usage.`);
    }
  }
  if (typeof opts.host !== "string" || !opts.host) fail("HOST env var is not valid.");
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    fail("PORT env var is not valid. PORT must be a number from 1 to 65535.");
  }
  opts.dataDir = path.resolve(opts.dataDir);
  return opts;
}

function pythonVersion(cmd, pre = []) {
  const r = spawnSync(cmd, [...pre, "-c", "import sys; print(sys.version_info[0]*100+sys.version_info[1])"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.error || r.status !== 0) return null;
  const n = Number((r.stdout || "").trim());
  return Number.isFinite(n) ? n : null;
}

function findPython() {
  const candidates = [];
  if (process.env.MCP_EVAL_BENCH_PYTHON) candidates.push([process.env.MCP_EVAL_BENCH_PYTHON, []]);
  if (process.platform === "win32") {
    candidates.push(["py", ["-3"]], ["python", []], ["python3", []]);
  } else {
    candidates.push(["python3", []], ["python", []]);
  }
  let best = null;
  for (const [cmd, pre] of candidates) {
    const ver = pythonVersion(cmd, pre);
    if (ver === null) continue;
    if (ver >= MIN_PY) return { cmd, pre, ver };
    best = best || { cmd, pre, ver };
  }
  if (best) fail(`Python ${Math.floor(best.ver / 100)}.${best.ver % 100} found. Python 3.11 or newer is required. Install it from https://www.python.org/downloads/`);
  fail("Python 3.11 or newer was not found. Install it from https://www.python.org/downloads/");
}

function venvPython(venvDir) {
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

function ensureVenv(py) {
  const venvDir = process.env.MCP_EVAL_BENCH_VENV || path.join(defaultDataDir(), "venv");
  const vpy = venvPython(venvDir);
  if (!fs.existsSync(vpy)) {
    console.log(`Creating Python environment at ${venvDir} ...`);
    fs.mkdirSync(path.dirname(venvDir), { recursive: true });
    const r = spawnSync(py.cmd, [...py.pre, "-m", "venv", venvDir], { stdio: "inherit" });
    if (r.status !== 0 || !fs.existsSync(vpy)) fail("Could not create the Python environment.");
  }
  const reqFile = path.join(PKG_ROOT, "requirements.txt");
  const reqHash = createHash("sha256").update(fs.readFileSync(reqFile)).digest("hex").slice(0, 16);
  const marker = path.join(venvDir, `.requirements-${reqHash}`);
  if (!fs.existsSync(marker)) {
    console.log("Installing Python requirements (first run only) ...");
    const r = spawnSync(vpy, ["-m", "pip", "install", "--disable-pip-version-check", "-r", reqFile], { stdio: "inherit" });
    if (r.status !== 0) fail("Could not install Python requirements. Check your network and Python version.");
    for (const name of fs.readdirSync(venvDir)) {
      if (name.startsWith(".requirements-")) fs.rmSync(path.join(venvDir, name), { force: true });
    }
    fs.writeFileSync(marker, reqHash);
  }
  return vpy;
}

function prepareDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const envPath = path.join(dataDir, ".env");
  if (!fs.existsSync(envPath)) {
    const example = path.join(PKG_ROOT, ".env.example");
    if (fs.existsSync(example)) {
      fs.copyFileSync(example, envPath);
      console.log(`Created ${envPath} from the template. Add model keys there or on the Models page.`);
    }
  }
}

const opts = parseArgs(process.argv.slice(2));
const py = findPython();
const vpy = ensureVenv(py);
prepareDataDir(opts.dataDir);

const shownHost = ["0.0.0.0", "::"].includes(opts.host) ? "127.0.0.1" : opts.host;
console.log(`MCP Eval Bench ${PKG.version}`);
console.log(`  URL:      http://${shownHost}:${opts.port}`);
console.log(`  Data dir: ${opts.dataDir}  (.env and eval-bench.db stay here)`);

const child = spawn(vpy, ["-m", "backend", "--host", opts.host, "--port", String(opts.port)], {
  cwd: PKG_ROOT,
  stdio: "inherit",
  env: { ...process.env, EVAL_DATA_DIR: opts.dataDir, PYTHONUNBUFFERED: "1" },
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}
child.on("error", (err) => fail(`Could not start the server: ${err.message}`));
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
