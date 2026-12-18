from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Protocol


class LLMClient(Protocol):
    """Anything that turns a (system, user) prompt pair into text. Injected, never imported."""

    def complete(self, system: str, user: str, max_tokens: int | None = None) -> str: ...


class StubLLM:
    """Deterministic stand-in: returns a canned reply, or one picked by a keyword in the prompt."""

    def __init__(self, reply: str | dict[str, str] = "{}") -> None:
        self._reply = reply
        self.calls: list[tuple[str, str]] = []

    def complete(self, system: str, user: str, max_tokens: int | None = None) -> str:
        self.calls.append((system, user))
        if isinstance(self._reply, str):
            return self._reply
        for keyword, reply in self._reply.items():
            if keyword in user:
                return reply
        return "{}"


PLACEHOLDER_TOKEN = "{{ulp_token}}"
DEFAULT_BASE_URL = "http://127.0.0.1:30001"
DEFAULT_PROXY_PATH = "/v1/messages"
DEFAULT_MODEL = "deepseek-v4.1-flash"
DEFAULT_SUBSOURCE = "so-sched"


class LLMError(RuntimeError):
    """The gateway failed or answered something unusable. Never carries the token or the prompt."""


class GatewayLLM:
    """Chat through the same internal relay the memory agent uses (`/rest` + `mcp-proxy-path`).

    The backend route in front of it speaks the Anthropic messages protocol. The relay swaps the
    `{{ulp_token}}` placeholder for the caller's real token, so no credential lives in this process.

    SO_SCHED_LLM_MODEL         model id (default deepseek-v4.1-flash)
    SO_MEMORY_GATEWAY_BASE_URL  relay origin (legacy: SO_MEMORY_EMBED_BASE_URL)
    SO_MEMORY_GATEWAY_TOKEN     optional credential (legacy: SO_MEMORY_EMBED_TOKEN)
    SO_MEMORY_GATEWAY_PATH      relay HTTP path (default /rest)
    SO_MEMORY_CHAT_PROXY_PATH   downstream route (default /v1/messages)
    SO_MEMORY_CHAT_MODEL        fallback model id when SO_SCHED_LLM_MODEL is unset
    """

    def __init__(
        self,
        base_url: str | None = None,
        token: str | None = None,
        model: str | None = None,
        *,
        relay_path: str | None = None,
        proxy_path: str | None = None,
        max_tokens: int = 1024,
        timeout: float = 60,
        subsource: str = DEFAULT_SUBSOURCE,
        post=None,
    ) -> None:
        base = (
            base_url or os.environ.get("SO_MEMORY_GATEWAY_BASE_URL")
            or os.environ.get("SO_MEMORY_EMBED_BASE_URL") or DEFAULT_BASE_URL
        ).rstrip("/")
        path = relay_path or (os.environ.get("SO_MEMORY_GATEWAY_PATH") or "").strip() or "/rest"
        self.endpoint = f"{base}/{path.lstrip('/')}"
        self.proxy_path = proxy_path or (os.environ.get("SO_MEMORY_CHAT_PROXY_PATH") or "").strip() or DEFAULT_PROXY_PATH
        self.token = token or os.environ.get("SO_MEMORY_GATEWAY_TOKEN") or os.environ.get("SO_MEMORY_EMBED_TOKEN") or PLACEHOLDER_TOKEN
        self.model = model or os.environ.get("SO_SCHED_LLM_MODEL") or os.environ.get("SO_MEMORY_CHAT_MODEL") or DEFAULT_MODEL
        self.max_tokens = max_tokens
        self.timeout = timeout
        self.subsource = subsource
        # Injection seam for tests: post(url, headers, body_bytes, timeout) -> (status, text).
        self._post = post or _http_post

    def complete(self, system: str, user: str, max_tokens: int | None = None) -> str:
        body = {
            "model": self.model,
            "max_tokens": max_tokens or self.max_tokens,
            "temperature": 0,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
        headers = {
            "content-type": "application/json; charset=utf-8",
            "mcp-proxy-path": self.proxy_path,
            "x-llm-subsource": self.subsource,
            "cookie": f"token={self.token}",
        }
        try:
            status, raw = self._post(self.endpoint, headers, json.dumps(body).encode(), self.timeout)
        except Exception as exc:  # noqa: BLE001 - a fetch error can echo the URL, cookie or body
            raise LLMError(f"gateway chat request failed ({type(exc).__name__})") from None
        return _parse(status, raw)


def _http_post(url: str, headers: dict[str, str], body: bytes, timeout: float) -> tuple[int, str]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:  # noqa: S310 - operator config
            return res.status, res.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def _parse(status: int, raw: str) -> str:
    try:
        data = json.loads(raw)
    except ValueError:
        raise LLMError(f"gateway chat returned a non-JSON body (HTTP {status})") from None
    if not isinstance(data, dict):
        raise LLMError(f"gateway chat returned an unexpected body (HTTP {status})")
    # The relay may wrap the message as {code, info}; a bare message is accepted too.
    wrapped = isinstance(data.get("info"), dict)
    msg = data["info"] if wrapped else data
    code = data.get("code")
    code_bad = wrapped and isinstance(code, (int, str)) and str(code) != "200"
    if not 200 <= status < 300 or code_bad:
        detail = str(data.get("msg") or "")[:200]
        raise LLMError(f"gateway chat failed (HTTP {status}{f', code {code}' if code is not None else ''})" + (f": {detail}" if detail else ""))
    blocks = msg.get("content")
    if not isinstance(blocks, list):
        raise LLMError("gateway chat returned no content blocks")
    # Only text blocks are the answer; thinking blocks are not.
    return "".join(b["text"] for b in blocks if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))


def llm_from_env() -> LLMClient | None:
    """The gateway when `SO_SCHED_LLM=gateway`, otherwise None so intake stays manual."""
    if os.environ.get("SO_SCHED_LLM", "").strip().lower() == "gateway":
        return GatewayLLM()
    return None
