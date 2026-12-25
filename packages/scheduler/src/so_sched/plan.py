from __future__ import annotations

from typing import Any

# What a task's memory chain may hold. Mirrors the `sources` the agent's recall accepts, which
# validates them again: this only keeps junk out of the task row and bounds its size.
MAX_SOURCES = 20
DEFAULT_K = 20
LAYERS = ("L0", "L1", "L2")
_PROJECT_TYPES = ("project", "project-docs")
_BARE_TYPES = ("lessons", "persona")


def _str(v: Any, limit: int, *, allow_empty: bool = False) -> str:
    if not isinstance(v, str) or len(v) > limit or (not v and not allow_empty):
        raise ValueError("plan source has a missing or oversized field")
    return v


def _int(v: Any, lo: int, hi: int, name: str) -> int:
    if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
        raise ValueError(f"{name} must be an integer from {lo} to {hi}")
    return v


def _sections(v: Any) -> list[list[str]]:
    if not isinstance(v, list) or len(v) > 50:
        raise ValueError("sections must be a list of heading paths")
    out = []
    for path in v:
        if not isinstance(path, list) or not 0 < len(path) <= 10:
            raise ValueError("a section is a non-empty list of headings")
        out.append([_str(h, 200) for h in path])
    return out


def _source(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("a plan source must be an object")
    kind = raw.get("type")
    out: dict[str, Any] = {"type": kind}
    if kind == "workspace":
        # '' is a real project: sessions recorded without one.
        out["workspace"] = _str(raw.get("workspace"), 500, allow_empty=True)
        layers = raw.get("layers")
        if layers is not None:
            if not isinstance(layers, list) or not layers or any(l not in LAYERS for l in layers):
                raise ValueError("layers must be a non-empty subset of L0, L1, L2")
            out["layers"] = [l for l in LAYERS if l in layers]
    elif kind == "document":
        out["docId"] = _str(raw.get("docId"), 200)
        if raw.get("sections") is not None:
            out["sections"] = _sections(raw["sections"])
    elif kind in _PROJECT_TYPES:
        out["workspace"] = _str(raw.get("workspace"), 500)
    elif kind not in _BARE_TYPES:
        raise ValueError("source type must be workspace, document, project, project-docs, lessons or persona")
    # A display name only for the panel; it never reaches the agent.
    if raw.get("name") is not None:
        out["name"] = _str(raw["name"], 200, allow_empty=True)
    return out


def clean_plan(raw: Any) -> dict[str, Any]:
    """A task's memory chain, checked. No sources means everything its assignee may read."""
    if not isinstance(raw, dict):
        raise ValueError("plan must be an object")
    from .pull import DEFAULT_TOKEN_BUDGET

    sources = raw.get("sources", [])
    if not isinstance(sources, list) or len(sources) > MAX_SOURCES:
        raise ValueError(f"sources must be a list of at most {MAX_SOURCES}")
    out = {
        "sources": [_source(s) for s in sources],
        "k": _int(raw.get("k", DEFAULT_K), 1, 100, "k"),
        "budget": _int(raw.get("budget", DEFAULT_TOKEN_BUDGET), 100, 100_000, "budget"),
    }
    # Which saved chain this was copied from. Shown on the card; never used to read memory.
    chain = raw.get("chain")
    if chain is not None:
        if not isinstance(chain, dict):
            raise ValueError("chain must be an object")
        out["chain"] = {"id": _str(chain.get("id"), 80), "name": _str(chain.get("name"), 80, allow_empty=True)}
    return out


def memory_options(plan: Any) -> tuple[list[dict[str, Any]] | None, int | None, int | None]:
    """What recall should be told: its sources (None = unrestricted), k and token budget."""
    if not isinstance(plan, dict):
        return None, None, None
    try:
        clean = clean_plan(plan)
    except ValueError:
        return None, None, None  # a plan that no longer validates falls back to the default read
    sources = [{k: v for k, v in s.items() if k != "name"} for s in clean["sources"]]
    return (sources or None), clean["k"], clean["budget"]


RUN_AGENTS = ("claude", "codex")
RUN_MODES = ("read", "edit")


def clean_run_plan(raw: Any) -> dict[str, Any]:
    """Who does a task: its assignee (`self`), a local coding agent, or a registered digital employee.

    This only records the choice. Starting anything still goes through dispatch, which applies the
    deployment profile and every run check again.
    """
    if not isinstance(raw, dict):
        raise ValueError("run plan must be an object")
    kind = raw.get("kind")
    if kind == "self":
        return {"kind": "self"}
    if kind == "executor":
        out = {"kind": "executor", "executor_id": _str(raw.get("executor_id"), 200)}
        if "auto" in raw:
            if not isinstance(raw["auto"], bool):
                raise ValueError("run auto must be boolean")
            out["auto"] = raw["auto"]
        return out
    if kind == "agent":
        agent, mode = raw.get("agent"), raw.get("mode", "read")
        if agent not in RUN_AGENTS or mode not in RUN_MODES:
            raise ValueError("agent must be claude or codex, and mode read or edit")
        return {
            "kind": "agent",
            "agent": agent,
            "cwd": _str(raw.get("cwd"), 1000, allow_empty=True),
            "mode": mode,
            "interactive": raw.get("interactive") is True,
        }
    raise ValueError("run kind must be self, agent or executor")


def clean_workspace(raw: Any) -> dict[str, str]:
    """The project a task is about: `key` is `host/owner/repo` like the memory's workspace, `label` is for display.

    Never a filesystem path: the key is only a relevance hint and does not change who may read what.
    """
    if not isinstance(raw, dict):
        raise ValueError("workspace must be an object")
    key = _str(raw.get("key"), 300)
    if key.startswith(("/", "~")) or ".." in key.split("/"):
        raise ValueError("workspace key is a project name like host/owner/repo, not a path")
    label = raw.get("label")
    return {"key": key, "label": _str(label, 120, allow_empty=True) if label is not None else key.rsplit("/", 1)[-1]}
