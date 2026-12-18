from __future__ import annotations

import os
import re
from typing import Any
from urllib.parse import urlparse

from .models import Executor

CALLBACK_STATUSES = frozenset({"started", "progress", "completed", "failed"})
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

MAX_NAME = 64
MAX_ARGV = 64
MAX_ARG_LEN = 4096
MAX_TIMEOUT_S = 24 * 3600
DEFAULT_TIMEOUT_S = 1800
MAX_EXECUTORS_PER_OWNER = 20
MAX_SUMMARY = 4000
MAX_ERROR = 500

AGENTS = ("claude", "codex")
MODES = ("read", "edit")
_SPEC_KEYS = {
    "command": {"argv", "cwd", "timeout_s", "env"},
    "http": {"url"},
    "agent": {"agent", "cwd", "mode", "model", "timeout_s", "env", "auto", "interactive"},
}
# What a spawned child inherits from the scheduler. Everything else has to be named in `env`.
BASE_ENV = ("PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TERM")
# A model name may not start with a dash, or it could be read as a flag.
_MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}")
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,63}")
# The scheduler's and the memory agent's own credentials never reach an executor.
RESERVED_ENV_PREFIXES = ("SO_SCHED_", "SO_MIND_", "SO_MEMORY_")
MAX_ENV = 32


def validate_spec(kind: str, spec: Any) -> str | None:
    """None when the registration is well-formed, otherwise why not.

    A spec is trusted configuration its owner typed in; no task text ever reaches it.
    """
    if kind not in _SPEC_KEYS:
        return f"kind must be one of {sorted(_SPEC_KEYS)}"
    if not isinstance(spec, dict):
        return "spec must be an object"
    extra = set(spec) - _SPEC_KEYS[kind]
    if extra:
        return f"unknown spec fields: {sorted(extra)}"
    if kind == "command":
        argv = spec.get("argv")
        if not isinstance(argv, list) or not argv or len(argv) > MAX_ARGV:
            return f"argv must be a non-empty list of at most {MAX_ARGV} strings"
        if not all(isinstance(a, str) and a and len(a) <= MAX_ARG_LEN for a in argv):
            return "every argv entry must be a non-empty string"
        if "cwd" in spec and not (isinstance(spec["cwd"], str) and spec["cwd"]):
            return "cwd must be a non-empty string"
        return _check_env(spec.get("env")) or _check_timeout(spec.get("timeout_s"))
    if kind == "agent":
        if spec.get("agent") not in AGENTS:
            return f"agent must be one of {list(AGENTS)}"
        cwd = spec.get("cwd")
        if not isinstance(cwd, str) or not os.path.isabs(cwd) or len(cwd) > MAX_ARG_LEN:
            return "cwd must be an absolute path"
        if not os.path.isdir(cwd):
            return "cwd is not a directory on this machine"
        if is_too_wide(cwd):
            return "cwd is too broad: pick a project folder, not your home folder or a parent of it"
        if spec.get("auto", True) is not True:
            return "auto must be true when present"
        if not isinstance(spec.get("interactive", False), bool):
            return "interactive must be true or false"
        if spec.get("mode", "read") not in MODES:
            return f"mode must be one of {list(MODES)}"
        model = spec.get("model")
        if model is not None and not (isinstance(model, str) and _MODEL.fullmatch(model)):
            return "model is not a valid model name"
        return _check_env(spec.get("env")) or _check_timeout(spec.get("timeout_s"))
    url = spec.get("url")
    if not isinstance(url, str):
        return "url is required"
    try:
        parsed = urlparse(url)
        host = parsed.hostname
        parsed.port  # noqa: B018 - raises on a malformed port
    except ValueError:
        return "url is not valid"
    if parsed.scheme not in ("http", "https") or parsed.username or parsed.password:
        return "url must be http(s) without credentials"
    if host not in LOOPBACK_HOSTS:
        return "an http executor must be on this machine (127.0.0.1, localhost or ::1)"
    return None


def is_too_wide(path: str) -> bool:
    """The home folder, a parent of it, or the root. An agent there could read or change everything."""
    real = os.path.realpath(path)
    home = os.path.realpath(os.path.expanduser("~"))
    return real == home or home.startswith(real.rstrip(os.sep) + os.sep) or real == os.path.dirname(real)


def _check_env(env: Any) -> str | None:
    if env is None:
        return None
    if not isinstance(env, list) or len(env) > MAX_ENV:
        return f"env must be a list of at most {MAX_ENV} variable names"
    for name in env:
        if not isinstance(name, str) or not _ENV_NAME.fullmatch(name):
            return "env entries must be variable names"
        if name.upper().startswith(RESERVED_ENV_PREFIXES):
            return f"env may not pass {name}: it is reserved for so-mind"
    return None


def _check_timeout(t: Any) -> str | None:
    if t is not None and (not isinstance(t, int) or isinstance(t, bool) or not 1 <= t <= MAX_TIMEOUT_S):
        return f"timeout_s must be an integer between 1 and {MAX_TIMEOUT_S}"
    return None


def validate_name(name: Any) -> str | None:
    if not isinstance(name, str) or not name.strip() or len(name) > MAX_NAME:
        return f"name must be 1 to {MAX_NAME} characters"
    return None


def validate_dispatch_ref(body: dict[str, Any]) -> str | None:
    """Both ids plus the dispatch token: a stale retry can never settle or read for the wrong attempt."""
    for key in ("task_id", "dispatch_id", "token"):
        if not isinstance(body.get(key), str) or not body[key].strip():
            return f"{key} is required"
    return None


def validate_callback(body: dict[str, Any]) -> str | None:
    """None when the callback is well-formed, otherwise why not."""
    problem = validate_dispatch_ref(body)
    if problem:
        return problem
    if body.get("status") not in CALLBACK_STATUSES:
        return f"status must be one of {sorted(CALLBACK_STATUSES)}"
    for key in ("summary", "error"):
        if body.get(key) is not None and not isinstance(body[key], str):
            return f"{key} must be a string"
    return None


def clip(text: str | None, limit: int) -> str | None:
    if text is None:
        return None
    return text if len(text) <= limit else text[: limit - 1] + "…"


def public_view(e: Executor) -> dict[str, Any]:
    """What a listing may show. The spec itself stays private: argv can carry credentials."""
    if e.kind == "agent":
        where = os.path.basename(e.spec.get("cwd", "").rstrip("/")) or "/"
        how = e.spec.get("mode", "read") + (", terminal" if e.spec.get("interactive") else "")
        target = f"{e.spec.get('agent')} in {where} ({how})"
    elif e.kind == "command":
        argv = e.spec.get("argv") or [""]
        target = argv[0].replace("\\", "/").rsplit("/", 1)[-1]
    else:
        target = urlparse(str(e.spec.get("url", ""))).netloc
    return {"id": e.id, "name": e.name, "kind": e.kind, "owner_user_id": e.owner_user_id, "target": target}
