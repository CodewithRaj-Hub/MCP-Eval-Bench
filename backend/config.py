"""Settings and model profiles for MCP Eval Bench, read from `.env` and env vars.

Keys stay on the server. Public status and profile data never include a key.
Custom OpenAI-compatible providers are listed in `providers.json` (no secrets);
their API keys live in `.env`.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
# Local data (.env, providers.json) stays in DATA_DIR. Default: package root.
# The npm launcher sets EVAL_DATA_DIR so files never go inside node_modules.
DATA_DIR = Path(os.environ.get("EVAL_DATA_DIR") or ROOT)
ENV_PATH = DATA_DIR / ".env"
PROVIDERS_PATH = DATA_DIR / "providers.json"

DEFAULT_BASE = {
    "openai": None,
    "openrouter": "https://openrouter.ai/api/v1",
}
BUILTIN_IDS = ("openai", "openrouter", "azure")
BUILTIN_ENV = {
    "openai": {
        "key": "OPENAI_API_KEY", "base": "OPENAI_BASE_URL",
        "model": "OPENAI_MODEL", "extra": "EVAL_EXTRA_MODELS_OPENAI",
    },
    "openrouter": {
        "key": "OPENROUTER_API_KEY", "base": "OPENROUTER_BASE_URL",
        "model": "OPENROUTER_MODEL", "extra": "EVAL_EXTRA_MODELS_OPENROUTER",
    },
    "azure": {
        "key": "AZURE_API_KEY", "base": "AZURE_OPENAI_ENDPOINT",
        "model": "AZURE_OPENAI_MODEL", "extra": "AZURE_OPENAI_MODELS",
    },
}


def read_env() -> dict[str, str]:
    """Effective values: `.env` first, then process env for keys not in `.env`."""
    merged = {k: v for k, v in os.environ.items() if v != ""}
    file_values = {k: v for k, v in dotenv_values(ENV_PATH).items() if v is not None}
    merged.update(file_values)
    return {k: str(v).strip() for k, v in merged.items() if str(v).strip()}


def _line_value(value) -> str:
    return str(value if value is not None else "").strip().replace("\r", " ").replace("\n", " ")


def write_env(updates: dict[str, str]) -> None:
    """Update keys in `.env` and keep comments and other lines as they are."""
    clean = {str(k): _line_value(v) for k, v in (updates or {}).items()}
    if not clean:
        return
    lines = ENV_PATH.read_text(encoding="utf-8").splitlines() if ENV_PATH.exists() else []
    out: list[str] = []
    for line in lines:
        m = re.match(r"^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
        if m and m.group(2) in clean:
            key = m.group(2)
            out.append(f"{key}={clean.pop(key)}")
        else:
            out.append(line)
    if clean:
        if out and out[-1].strip():
            out.append("")
        for key, value in clean.items():
            out.append(f"{key}={value}")
    ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = ENV_PATH.with_name(ENV_PATH.name + ".tmp")
    tmp.write_text("\n".join(out) + "\n", encoding="utf-8")
    os.replace(tmp, ENV_PATH)


def _drop_env_keys(keys: set[str]) -> None:
    if not keys or not ENV_PATH.exists():
        return
    lines = ENV_PATH.read_text(encoding="utf-8").splitlines()
    out = []
    for line in lines:
        m = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
        if m and m.group(1) in keys:
            continue
        out.append(line)
    ENV_PATH.write_text("\n".join(out) + "\n", encoding="utf-8")


def _custom_providers() -> list[dict]:
    try:
        data = json.loads(PROVIDERS_PATH.read_text(encoding="utf-8"))
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    return [
        p for p in data
        if isinstance(p, dict) and p.get("id") and p.get("baseUrl") and p.get("model")
    ]


def _save_custom(providers: list[dict]) -> None:
    PROVIDERS_PATH.parent.mkdir(parents=True, exist_ok=True)
    PROVIDERS_PATH.write_text(json.dumps(providers, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _custom_key_env(pid: str) -> str:
    return f"EVAL_{pid.upper()}_API_KEY"


def _custom_extra_env(pid: str) -> str:
    return f"EVAL_EXTRA_MODELS_{pid.upper()}"


def profile_ids(env: dict[str, str] | None = None) -> list[str]:
    ids = list(BUILTIN_IDS)
    for p in _custom_providers():
        if p["id"] not in ids:
            ids.append(p["id"])
    return ids


def extra_models(env: dict[str, str], pid: str) -> list[str]:
    if pid in BUILTIN_ENV:
        env_key = BUILTIN_ENV[pid]["extra"]
    else:
        env_key = _custom_extra_env(pid)
    raw = env.get(env_key) or ""
    out: list[str] = []
    for part in re.split(r"[\n,]+", raw):
        item = part.strip()
        if item and item not in out:
            out.append(item)
    return out


def _join_extra(value) -> str:
    if isinstance(value, (list, tuple)):
        parts = [str(x).strip() for x in value]
    else:
        parts = [p.strip() for p in re.split(r"[\n,]+", str(value or ""))]
    out: list[str] = []
    for part in parts:
        if part and part not in out:
            out.append(part)
    return ",".join(out)


def _azure_key_env(env: dict[str, str]) -> str:
    if not env.get("AZURE_API_KEY") and env.get("AZURE_OPENAI_API_KEY"):
        return "AZURE_OPENAI_API_KEY"
    return "AZURE_API_KEY"


def split_azure_model(value: str) -> tuple[str, str]:
    """Split an Azure model entry `deployment@api-version` into (deployment, version).

    A plain deployment name returns (name, ""). The version is empty when the
    text after `@` is not a version string.
    """
    text = str(value or "").strip()
    if "@" not in text:
        return text, ""
    name, ver = text.rsplit("@", 1)
    name, ver = name.strip(), ver.strip()
    if name and ver and re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z.\-]*", ver) and any(ch.isdigit() for ch in ver):
        return name, ver
    return text, ""


def _int(env: dict[str, str], name: str, default: int) -> int:
    try:
        return int(env.get(name, default))
    except (TypeError, ValueError):
        return default


def _float(env: dict[str, str], name: str, default: float) -> float:
    try:
        return float(env.get(name, default))
    except (TypeError, ValueError):
        return default


def limits() -> dict:
    env = read_env()
    return {
        "maxModelTurns": max(1, _int(env, "EVAL_MAX_MODEL_TURNS", 12)),
        "maxToolCalls": max(1, _int(env, "EVAL_MAX_TOOL_CALLS", 40)),
        "threshold": min(1.0, max(0.0, _float(env, "EVAL_THRESHOLD", 0.5))),
        "requestTimeout": max(5.0, _float(env, "EVAL_REQUEST_TIMEOUT_SECONDS", 120.0)),
        "runTimeout": max(30.0, _float(env, "EVAL_RUN_TIMEOUT_SECONDS", 900.0)),
    }


def _profile(env: dict[str, str], pid: str) -> dict:
    """Build one profile. `key` is private; use public_profile() for the UI."""
    if pid == "openai":
        key = env.get("OPENAI_API_KEY", "")
        base = env.get("OPENAI_BASE_URL") or None
        model = env.get("OPENAI_MODEL") or "gpt-4o-mini"
        return {
            "id": "openai", "label": "OpenAI", "provider": "openai",
            "baseUrl": base, "model": model, "key": key,
            "keyEnv": "OPENAI_API_KEY", "baseEnv": "OPENAI_BASE_URL",
            "modelEnv": "OPENAI_MODEL", "extraEnv": "EVAL_EXTRA_MODELS_OPENAI",
        }
    if pid == "openrouter":
        key = env.get("OPENROUTER_API_KEY", "")
        base = env.get("OPENROUTER_BASE_URL") or DEFAULT_BASE["openrouter"]
        model = env.get("OPENROUTER_MODEL") or "openai/gpt-4o-mini"
        return {
            "id": "openrouter", "label": "OpenRouter", "provider": "openrouter",
            "baseUrl": base, "model": model, "key": key,
            "keyEnv": "OPENROUTER_API_KEY", "baseEnv": "OPENROUTER_BASE_URL",
            "modelEnv": "OPENROUTER_MODEL", "extraEnv": "EVAL_EXTRA_MODELS_OPENROUTER",
        }
    if pid == "azure":
        key = env.get("AZURE_API_KEY") or env.get("AZURE_OPENAI_API_KEY", "")
        raw_endpoint = (env.get("AZURE_OPENAI_ENDPOINT") or "").strip()
        deployment = (env.get("AZURE_OPENAI_DEPLOYMENT") or env.get("AZURE_OPENAI_DEPLOYMENT_NAME") or "").strip()
        url_version = ""
        if "?" in raw_endpoint:
            raw_endpoint, query = raw_endpoint.split("?", 1)
            for pair in query.split("&"):
                if "=" in pair:
                    qk, qv = pair.split("=", 1)
                    if qk.strip().lower() in ("api-version", "api_version"):
                        url_version = qv.strip()
        raw_endpoint = raw_endpoint.strip().rstrip("/")
        low_raw = raw_endpoint.lower()
        if low_raw.endswith("/chat/completions"):
            raw_endpoint = raw_endpoint[: -len("/chat/completions")].rstrip("/")
        version = env.get("AZURE_OPENAI_API_VERSION") or url_version or "2025-04-01-preview"
        endpoint = raw_endpoint
        direct_base = None
        low = endpoint.lower()
        marker = "/openai/deployments/"
        if marker in low:
            idx = low.index(marker)
            direct_base = endpoint[: idx + len(marker)]
            tail_dep = endpoint[idx + len(marker):].split("/")[0]
            if tail_dep and not deployment:
                deployment = tail_dep
            endpoint = endpoint[:idx]
        if endpoint.lower().endswith("/api"):
            endpoint = endpoint[:-4]
        endpoint = endpoint.rstrip("/")
        model = env.get("AZURE_OPENAI_MODEL") or deployment
        # Bearer-key gateway style, as given by the user:
        # POST {host}/api/openai/deployments/{deployment}/chat/completions?api-version={version}
        # Authorization: Bearer <key>
        # Accepted AZURE_OPENAI_ENDPOINT forms: https://host, https://host/api,
        # or the full https://host/api/openai/deployments/{deployment} path.
        if direct_base:
            azure_base = direct_base if direct_base.endswith("/") else direct_base + "/"
        elif endpoint:
            azure_base = f"{endpoint}/api/openai/deployments/"
        else:
            azure_base = None
        base = (azure_base + deployment) if (azure_base and deployment) else None
        return {
            "id": "azure", "label": "Azure OpenAI", "provider": "azure",
            "baseUrl": base, "model": model, "key": key,
            "endpoint": endpoint, "deployment": deployment, "apiVersion": version,
            "azureBase": azure_base,
            "keyEnv": _azure_key_env(env), "baseEnv": "AZURE_OPENAI_ENDPOINT",
            "modelEnv": "AZURE_OPENAI_MODEL", "extraEnv": "AZURE_OPENAI_MODELS",
        }
    for c in _custom_providers():
        if c.get("id") == pid:
            key_env = c.get("keyEnv") or _custom_key_env(pid)
            return {
                "id": pid, "label": c.get("label") or pid, "provider": "openai",
                "baseUrl": c.get("baseUrl"), "model": c.get("model") or "",
                "key": env.get(key_env, ""), "custom": True,
                "keyEnv": key_env, "extraEnv": _custom_extra_env(pid),
                "baseEnv": None, "modelEnv": None,
            }
    raise KeyError(pid)


def public_profile(p: dict) -> dict:
    problem = None
    if not p.get("baseUrl") and p["provider"] == "azure":
        problem = "Set AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_DEPLOYMENT in .env."
    if not p["model"]:
        problem = "Set the model name in .env."
    if not p["key"]:
        problem = f"Add the API key for {p['label']} on the Models page or in .env."
    out = {
        "id": p["id"], "label": p["label"], "provider": p["provider"],
        "baseUrl": p.get("baseUrl"), "model": p["model"],
        "ready": problem is None, "problem": problem,
        "custom": bool(p.get("custom")),
        "hasKey": bool(p.get("key")),
        "keyEnv": p.get("keyEnv"),
    }
    if p["provider"] == "azure":
        out["deployment"] = p.get("deployment")
        out["apiVersion"] = p.get("apiVersion")
        out["endpoint"] = p.get("endpoint")
    return out


def profiles(env: dict[str, str] | None = None) -> list[dict]:
    env = env if env is not None else read_env()
    out: list[dict] = []
    for pid in profile_ids(env):
        try:
            p = _profile(env, pid)
        except KeyError:
            continue
        pub = public_profile(p)
        pub["extraModels"] = extra_models(env, pid)
        out.append(pub)
    return out


def resolve_profile(pid: str, model_override: str | None = None, env: dict[str, str] | None = None) -> dict:
    """Return a private runtime profile (includes key) after checks."""
    env = env if env is not None else read_env()
    if pid not in profile_ids(env):
        raise ValueError(f"Unknown model profile: {pid}")
    p = _profile(env, pid)
    if model_override:
        model = model_override
        if p["provider"] == "azure":
            # An entry can be `deployment@api-version` to use its own API version.
            model, version = split_azure_model(model_override)
            if version:
                p["apiVersion"] = version
            p["model"] = model
            if p.get("azureBase"):
                p["baseUrl"] = p["azureBase"].rstrip("/") + "/" + model
        else:
            p["model"] = model
    info = public_profile(p)
    if not info["ready"]:
        raise ValueError(f"{p['label']} is not ready: {info['problem']}")
    return p


def role_defaults(env: dict[str, str] | None = None) -> dict:
    env = env if env is not None else read_env()
    host_pid = env.get("EVAL_HOST_PROFILE") or env.get("LLM_PROVIDER") or "openai"
    judge_pid = env.get("EVAL_JUDGE_PROFILE") or env.get("LLM_PROVIDER") or host_pid
    gen_pid = env.get("EVAL_GENERATOR_PROFILE") or judge_pid
    return {
        "host": {"profile": host_pid, "model": env.get("EVAL_HOST_MODEL") or ""},
        "judge": {"profile": judge_pid, "model": env.get("EVAL_JUDGE_MODEL") or ""},
        "generator": {"profile": gen_pid, "model": env.get("EVAL_GENERATOR_MODEL") or ""},
    }


def save_roles(payload: dict) -> dict:
    """Save role choices (profile + model for host, judge, generator) to `.env`."""
    env = read_env()
    allowed = set(profile_ids(env))
    updates: dict[str, str] = {}
    for role, suffix in (("host", "HOST"), ("judge", "JUDGE"), ("generator", "GENERATOR")):
        row = payload.get(role) or {}
        pid = str(row.get("profile") or "").strip()
        model = str(row.get("model") or "").strip()
        if pid and pid not in allowed:
            raise ValueError(f"Unknown model profile: {pid}")
        updates[f"EVAL_{suffix}_PROFILE"] = pid or "openai"
        updates[f"EVAL_{suffix}_MODEL"] = model
    write_env(updates)
    return status()


def update_profile(pid: str, payload: dict) -> dict:
    """Update one model profile: key, base URL, model, Azure fields, extra models."""
    env = read_env()
    if pid not in profile_ids(env):
        raise ValueError("Unknown model profile.")
    prof = _profile(env, pid)
    updates: dict[str, str] = {}
    azure_kept: list[str] = []

    def text(key: str):
        value = payload.get(key)
        return str(value).strip() if isinstance(value, str) else None

    api_key = text("apiKey")
    if api_key:
        updates[prof["keyEnv"]] = api_key

    if prof.get("custom"):
        providers = _custom_providers()
        changed = False
        for c in providers:
            if c.get("id") != pid:
                continue
            base = text("baseUrl")
            if base is not None:
                if not base.startswith(("http://", "https://")):
                    raise ValueError("Base URL must start with http:// or https://.")
                c["baseUrl"] = base.rstrip("/")
                changed = True
            model = text("model")
            if model is not None:
                if not model:
                    raise ValueError("Model name cannot be empty.")
                c["model"] = model
                changed = True
            label = text("label")
            if label:
                c["label"] = label
                changed = True
        if changed:
            _save_custom(providers)
    else:
        if prof["provider"] == "azure":
            old_dep = (prof.get("deployment") or "").strip()
            old_model = (prof.get("model") or "").strip()
            old_ver = (prof.get("apiVersion") or "").strip()
            new_dep = (text("deployment") or "") if "deployment" in payload else old_dep
            new_model = (text("model") or "") if "model" in payload else old_model
            new_ver = (text("apiVersion") or "") if "apiVersion" in payload else old_ver
            # If the default model field was not changed, follow the new deployment.
            if "deployment" in payload and new_dep and new_model in (old_dep, old_model, ""):
                new_model = new_dep
            if "endpoint" in payload:
                endpoint = text("endpoint") or ""
                if endpoint and not endpoint.startswith(("http://", "https://")):
                    raise ValueError("Azure endpoint must start with http:// or https://.")
                updates["AZURE_OPENAI_ENDPOINT"] = endpoint
            if "deployment" in payload:
                updates["AZURE_OPENAI_DEPLOYMENT"] = new_dep
            if "apiVersion" in payload:
                updates["AZURE_OPENAI_API_VERSION"] = text("apiVersion") or ""
            if "model" in payload or new_model != old_model:
                updates["AZURE_OPENAI_MODEL"] = new_model
            if new_dep != old_dep or new_model != old_model or new_ver != old_ver:
                # Keep the previous deployment and model in the list, never drop them.
                # Keep its API version when the version changed, as `name@version`.
                for name in (old_dep, old_model):
                    if not name or name in (new_dep, new_model):
                        continue
                    entry = f"{name}@{old_ver}" if (old_ver and old_ver != new_ver) else name
                    if entry not in azure_kept:
                        azure_kept.append(entry)
        else:
            if "baseUrl" in payload and prof.get("baseEnv"):
                base = text("baseUrl") or ""
                if base and not base.startswith(("http://", "https://")):
                    raise ValueError("Base URL must start with http:// or https://.")
                updates[prof["baseEnv"]] = base
            if "model" in payload and prof.get("modelEnv"):
                model = text("model") or ""
                if not model:
                    raise ValueError("Model name cannot be empty.")
                updates[prof["modelEnv"]] = model
    extras = list(extra_models(env, pid))
    extra_touched = False
    if "extraModels" in payload:
        extras = [x for x in _join_extra(payload.get("extraModels")).split(",") if x]
        extra_touched = True
    for name in azure_kept:
        if name not in extras:
            extras.append(name)
            extra_touched = True
    if extra_touched:
        updates[prof["extraEnv"]] = ",".join(extras)
    if updates:
        write_env(updates)
    fresh_env = read_env()
    pub = public_profile(_profile(fresh_env, pid))
    pub["extraModels"] = extra_models(fresh_env, pid)
    return pub


def add_custom_provider(label: str, base_url: str, key: str, model: str) -> dict:
    label = (label or "").strip()
    base = (base_url or "").strip().rstrip("/")
    model = (model or "").strip()
    key = (key or "").strip()
    if not label:
        raise ValueError("Enter a provider name.")
    if not base.startswith(("http://", "https://")):
        raise ValueError("Base URL must start with http:// or https://.")
    if not model:
        raise ValueError("Enter a default model name.")
    slug = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:24] or "provider"
    providers = _custom_providers()
    existing = {p.get("id") for p in providers}
    pid = f"custom_{slug}"
    n = 2
    while pid in existing:
        pid = f"custom_{slug}_{n}"
        n += 1
    key_env = _custom_key_env(pid)
    providers.append({"id": pid, "label": label, "baseUrl": base, "model": model, "keyEnv": key_env})
    _save_custom(providers)
    if key:
        write_env({key_env: key})
    fresh_env = read_env()
    pub = public_profile(_profile(fresh_env, pid))
    pub["extraModels"] = extra_models(fresh_env, pid)
    return pub


def remove_custom_provider(pid: str) -> None:
    providers = _custom_providers()
    target = next((p for p in providers if p.get("id") == pid), None)
    if not target:
        raise ValueError("Only added providers can be removed.")
    _save_custom([p for p in providers if p.get("id") != pid])
    env = read_env()
    updates: dict[str, str] = {}
    for _role, suffix in (("host", "HOST"), ("judge", "JUDGE"), ("generator", "GENERATOR")):
        if env.get(f"EVAL_{suffix}_PROFILE") == pid:
            updates[f"EVAL_{suffix}_PROFILE"] = "openai"
            updates[f"EVAL_{suffix}_MODEL"] = ""
    if updates:
        write_env(updates)
    key_env = target.get("keyEnv") or _custom_key_env(pid)
    if env.get(key_env):
        _drop_env_keys({key_env})


def status() -> dict:
    env = read_env()
    try:
        import deepeval  # type: ignore

        dv = getattr(deepeval, "__version__", "unknown")
    except Exception:  # pragma: no cover
        dv = None
    try:
        import mcp  # type: ignore

        mv = getattr(mcp, "__version__", None) or "installed"
    except Exception:  # pragma: no cover
        mv = None
    return {
        "app": "MCP Eval Bench",
        "version": "1.0.0",
        "deepeval": dv,
        "mcpSdk": mv,
        "profiles": profiles(env),
        "roles": role_defaults(env),
        "limits": limits(),
    }
