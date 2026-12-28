"""Small OpenAI-compatible client for host, judge and generator model calls.

OpenAI, OpenRouter, Azure OpenAI and added providers all use the same
chat/completions shape. Azure uses the Bearer-key gateway URL the user gave.
"""
from __future__ import annotations

import json
import re
from typing import Any

from openai import OpenAI

from . import config


def make_client(profile: dict, timeout: float | None = None) -> OpenAI:
    base_url = profile.get("baseUrl")
    kwargs: dict[str, Any] = {"api_key": profile["key"], "timeout": timeout or config.limits()["requestTimeout"]}
    if profile["provider"] == "azure":
        kwargs["base_url"] = base_url
        kwargs["default_query"] = {"api-version": profile.get("apiVersion") or "2025-04-01-preview"}
    elif base_url:
        kwargs["base_url"] = base_url
    return OpenAI(**kwargs)


def chat(
    profile: dict,
    messages: list[dict],
    tools: list[dict] | None = None,
    tool_choice: Any = None,
) -> tuple[Any, dict]:
    """Run one chat/completions call. Returns (message, usage dict)."""
    client = make_client(profile)
    kwargs: dict[str, Any] = {"model": profile["model"], "messages": messages}
    if tools:
        kwargs["tools"] = tools
        kwargs["tool_choice"] = tool_choice or "auto"
    try:
        resp = client.chat.completions.create(**kwargs)
    except Exception as exc:
        clean = re.sub(r"sk-[A-Za-z0-9_\-]+", "sk-***", str(exc))[:500]
        hint = ""
        text = f"{type(exc).__name__} {clean}".lower()
        code = getattr(exc, "status_code", None)
        if "connection" in text or "resolve" in text or "timeout" in text or "proxy" in text:
            hint = (
                " Check the network or proxy for this provider, or pick a model from another ready provider "
                "on the Models page."
            )
        elif profile.get("provider") == "azure":
            if code in (401, 403) or "invalid subscription key" in text or "access denied" in text:
                hint = (
                    " Azure rejected the key for this deployment. The key may be valid for other deployments "
                    "only, or it may be wrong. Check the Azure key on the Models page."
                )
            elif code == 404 or "deploymentnotfound" in text or "not found" in text:
                hint = (
                    " The Azure gateway has no deployment with this name for this key. Use a deployment name "
                    "from the Azure deployments page, or change the deployment in .env."
                )
        raise ValueError(
            f"{profile.get('label', 'Model')} call failed for model {profile.get('model')}: {type(exc).__name__}: {clean}.{hint}"
        ) from exc
    usage = {}
    if getattr(resp, "usage", None):
        usage = {
            "prompt_tokens": int(getattr(resp.usage, "prompt_tokens", 0) or 0),
            "completion_tokens": int(getattr(resp.usage, "completion_tokens", 0) or 0),
            "total_tokens": int(getattr(resp.usage, "total_tokens", 0) or 0),
        }
    return resp.choices[0].message, usage


NON_CHAT = (
    "embed", "tts", "whisper", "dall-e", "moderation", "audio", "realtime",
    "transcribe", "sora", "image", "search-preview", "codex-mini",
)


def _is_chat(mid: str) -> bool:
    low = (mid or "").lower()
    return not any(word in low for word in NON_CHAT)


def _rows_from(data: Any) -> list[Any]:
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("data", "value", "items", "deployments", "models", "output", "result", "results"):
            val = data.get(key)
            if isinstance(val, list):
                return val
            if isinstance(val, dict):
                nested = _rows_from(val)
                if nested:
                    return nested
    return []


def _row_id(row: Any) -> str:
    if isinstance(row, str):
        return row.strip()
    if not isinstance(row, dict):
        return ""
    props = row.get("properties") if isinstance(row.get("properties"), dict) else {}
    for key in ("deploymentName", "deployment_name", "deployment", "name", "id", "model"):
        val = row.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    for key in ("deploymentName", "deployment_name", "name"):
        val = props.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _valid_model_id(mid: str) -> bool:
    """A deployment or model id has no spaces and is not a resource path."""
    if not mid or len(mid) > 120 or any(ch.isspace() for ch in mid):
        return False
    return not mid.startswith("/")


def _azure_deployments(profile: dict, timeout: float = 10.0) -> list[str]:
    """Try to list deployments from an Azure gateway. Many gateways return 404."""
    endpoint = (profile.get("endpoint") or "").rstrip("/")
    if not endpoint or not profile.get("key"):
        return []
    try:
        import httpx
    except Exception:
        return []
    version = profile.get("apiVersion") or "2025-04-01-preview"
    headers = {
        "Authorization": f"Bearer {profile['key']}",
        "api-key": profile["key"],
        "Accept": "application/json",
    }
    urls = [
        f"{endpoint}/api/openai/deployments?api-version={version}",
        f"{endpoint}/openai/deployments?api-version={version}",
        f"{endpoint}/api/openai/deployments",
        f"{endpoint}/openai/deployments",
        f"{endpoint}/api/openai/models?api-version={version}",
        f"{endpoint}/openai/models?api-version={version}",
        f"{endpoint}/v1/models",
        f"{endpoint}/api/v1/models",
    ]
    try:
        with httpx.Client(timeout=min(4.0, timeout), follow_redirects=True) as client:
            for url in urls:
                try:
                    resp = client.get(url, headers=headers)
                except Exception:
                    # The host is unreachable. Other paths on the same host will fail too.
                    break
                if resp.status_code >= 400:
                    continue
                try:
                    data = resp.json()
                except Exception:
                    continue
                ids: list[str] = []
                for row in _rows_from(data):
                    mid = _row_id(row)
                    if _valid_model_id(mid) and _is_chat(mid) and mid not in ids:
                        ids.append(mid)
                if ids:
                    return ids
    except Exception:
        return []
    return []


def list_models_source(profile: dict, timeout: float = 10.0) -> tuple[list[str], str]:
    """Return (chat model ids, source). source is provider, extra or configured."""
    configured = profile.get("model") or ""
    extra = config.extra_models(config.read_env(), profile.get("id") or "")
    if profile.get("provider") == "azure":
        found = _azure_deployments(profile, timeout=timeout)
        deployment = str(profile.get("deployment") or "").strip()
        out: list[str] = []
        for mid in [configured, deployment, *extra, *found]:
            mid = str(mid or "").strip()
            if mid and mid not in out and (_is_chat(mid) or mid == configured):
                out.append(mid)
        source = "provider" if found else ("extra" if (extra or (deployment and deployment != configured)) else "configured")
        return out, source
    client = make_client(profile, timeout=timeout)
    page = client.models.list()
    ids = [str(getattr(m, "id", "") or "") for m in (getattr(page, "data", None) or [])]
    ids = [x for x in ids if _valid_model_id(x)]
    seen: set[str] = set()
    out = []
    for mid in [configured, *ids, *extra]:
        if not mid or mid in seen:
            continue
        low = mid.lower()
        if mid != configured and mid not in extra and any(word in low for word in NON_CHAT):
            continue
        seen.add(mid)
        out.append(mid)
    rest = sorted(x for x in out if x != configured)
    source = "provider" if ids else ("extra" if extra else "configured")
    return (([configured] if configured in out else []) + rest), source


def list_models(profile: dict, timeout: float = 10.0) -> list[str]:
    """List chat model ids from the provider. Always includes configured and extra models."""
    return list_models_source(profile, timeout=timeout)[0]


def json_from_text(text: str) -> Any:
    """Extract the first JSON array or object from model text."""
    if not text:
        raise ValueError("Empty model output.")
    cleaned = text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        pass
    for opener, closer in (("[", "]"), ("{", "}")):
        start = cleaned.find(opener)
        end = cleaned.rfind(closer)
        if start != -1 and end > start:
            try:
                return json.loads(cleaned[start:end + 1])
            except json.JSONDecodeError:
                continue
    raise ValueError("Model output did not contain valid JSON.")
