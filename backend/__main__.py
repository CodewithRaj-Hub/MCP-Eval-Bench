"""Start MCP Eval Bench: python -m backend --host 127.0.0.1 --port 8011."""
from __future__ import annotations

import argparse
import os


def _env_port() -> int:
    try:
        return int(os.environ.get("PORT") or "8011")
    except ValueError:
        return 8011


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="mcp-eval-bench",
        description="Run the MCP Eval Bench server. A local test bench for MCP servers.",
    )
    parser.add_argument("--host", default=os.environ.get("HOST") or "127.0.0.1",
                        help="Bind host (default: 127.0.0.1, or the HOST env var).")
    parser.add_argument("--port", type=int, default=_env_port(),
                        help="Bind port (default: 8011, or the PORT env var).")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535.")

    import uvicorn

    uvicorn.run("backend.app:app", host=args.host, port=args.port)


if __name__ == "__main__":
    main()
