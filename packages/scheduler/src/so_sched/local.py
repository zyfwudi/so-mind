from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .executors import AGENTS, is_too_wide, validate_spec
from .models import Executor
from .store import Store
from .terminal import terminal_supported

PROBE_TIMEOUT_S = 5
CACHE_S = 60
MAX_WORKSPACES = 40
MAX_CONFIG_BYTES = 64 * 1024 * 1024
LABELS = {"claude": "Claude Code", "codex": "Codex"}
_VERSION = re.compile(r"\d+(?:\.\d+)+[\w.+-]*")


@dataclass
class LocalAgentInfo:
    id: str
    label: str
    installed: bool
    version: str | None = None
    # Only the program's own name is shown, never the path it was found at.
    program: str | None = None


@dataclass
class Workspace:
    path: str
    name: str
    # Which agents have worked here before, so the picker can offer the likely ones first.
    seen_by: list[str] = field(default_factory=list)
    last_used: int = 0


@dataclass
class RunningSession:
    """An agent open in a terminal right now. Folder and age only; nothing of what it is doing."""

    agent: str
    path: str
    name: str
    started_ago_s: int


@dataclass
class LocalInfo:
    agents: list[LocalAgentInfo]
    workspaces: list[Workspace]
    checked_at: int
    running: list[RunningSession] = field(default_factory=list)


def probe_agent(agent: str) -> LocalAgentInfo:
    program = shutil.which(agent)
    if program is None:
        return LocalAgentInfo(agent, LABELS[agent], False)
    version = None
    try:
        out = subprocess.run(  # noqa: S603 - fixed argv, no shell, no user input
            [program, "--version"], capture_output=True, text=True, timeout=PROBE_TIMEOUT_S, stdin=subprocess.DEVNULL,
            env={k: os.environ[k] for k in ("PATH", "HOME", "USER", "LANG", "TMPDIR") if k in os.environ},
        )
        found = _VERSION.search(out.stdout or out.stderr or "")
        version = found.group(0) if found else None
    except (subprocess.TimeoutExpired, OSError):
        pass  # installed but would not answer; still offered, the run itself will say what is wrong
    return LocalAgentInfo(agent, LABELS[agent], True, version, os.path.basename(program))


def _claude_projects(home: Path) -> dict[str, int]:
    """Folders Claude Code has been used in. Only the folder keys are read, nothing else in the file."""
    found: dict[str, int] = {}
    cfg = home / ".claude.json"
    try:
        if cfg.stat().st_size > MAX_CONFIG_BYTES:
            return found
        projects = json.loads(cfg.read_text("utf-8")).get("projects") or {}
    except (OSError, ValueError, AttributeError):
        return found
    sessions = home / ".claude" / "projects"
    for path in projects if isinstance(projects, dict) else []:
        if isinstance(path, str):
            found[path] = _mtime(sessions / re.sub(r"[^A-Za-z0-9]", "-", path))
    return found


def _codex_projects(home: Path) -> dict[str, int]:
    found: dict[str, int] = {}
    cfg = home / ".codex" / "config.toml"
    try:
        import tomllib

        if cfg.stat().st_size > MAX_CONFIG_BYTES:
            return found
        projects = tomllib.loads(cfg.read_text("utf-8")).get("projects") or {}
        stamp = _mtime(cfg)
    except (OSError, ValueError, ImportError, AttributeError):
        return found
    for path in projects if isinstance(projects, dict) else []:
        if isinstance(path, str):
            found[path] = stamp
    return found


def _mtime(path: Path) -> int:
    try:
        return int(path.stat().st_mtime * 1000)
    except OSError:
        return 0


def find_workspaces(home: Path | None = None) -> list[Workspace]:
    """Existing, project-sized folders the installed agents already know, most recently used first."""
    home = home or Path.home()
    merged: dict[str, Workspace] = {}
    for agent, source in (("claude", _claude_projects(home)), ("codex", _codex_projects(home))):
        for raw, stamp in source.items():
            if not os.path.isabs(raw) or not os.path.isdir(raw):
                continue
            real = os.path.realpath(raw)
            if is_too_wide(real):
                continue
            ws = merged.setdefault(real, Workspace(real, os.path.basename(real.rstrip(os.sep)) or real))
            if agent not in ws.seen_by:
                ws.seen_by.append(agent)
            ws.last_used = max(ws.last_used, stamp)
    ranked = sorted(merged.values(), key=lambda w: (-w.last_used, w.name.lower()))
    return ranked[:MAX_WORKSPACES]


_ELAPSED = re.compile(r"^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$")


def _elapsed_s(text: str) -> int:
    """ps etime (`[[dd-]hh:]mm:ss`) as seconds; 0 when it does not parse."""
    m = _ELAPSED.match(text.strip())
    if not m:
        return 0
    days, hours, mins, secs = (int(g or 0) for g in m.groups())
    return days * 86400 + hours * 3600 + mins * 60 + secs


def _program_agent(command: str) -> str | None:
    """Which agent a process command line is, when it is the agent itself.

    Claude Code runs as `.../claude-code/bin/claude.exe` (or plain `claude`); Codex as `codex`.
    The match is on the program's own file name, so a shell or editor that merely mentions the
    word, or a helper such as a codex background server, is not mistaken for a session.
    """
    first = command.strip().split(" -", 1)[0].split()
    program = os.path.basename(first[0]) if first else ""
    name = program.removesuffix(".exe")
    return name if name in AGENTS else None


def _process_cwd(pid: int) -> str | None:
    try:
        out = subprocess.run(  # noqa: S603 - fixed argv, numeric pid from ps
            ["lsof", "-a", "-d", "cwd", "-p", str(pid), "-Fn"],
            capture_output=True, text=True, timeout=PROBE_TIMEOUT_S, stdin=subprocess.DEVNULL,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None
    for line in out.stdout.splitlines():
        if line.startswith("n"):
            return line[1:]
    return None


def _list_processes() -> list[tuple[int, str, str, str]]:
    """(pid, tty, elapsed, command) for every process, or nothing when ps is unavailable."""
    try:
        out = subprocess.run(  # noqa: S603 - fixed argv
            ["ps", "-axo", "pid=,tty=,etime=,command="],
            capture_output=True, text=True, timeout=PROBE_TIMEOUT_S, stdin=subprocess.DEVNULL,
        )
    except (subprocess.TimeoutExpired, OSError):
        return []
    rows = []
    for line in out.stdout.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4 and parts[0].isdigit():
            rows.append((int(parts[0]), parts[1], parts[2], parts[3]))
    return rows


def find_running(processes=None, cwd_of=None) -> list[RunningSession]:  # noqa: ANN001
    """Agents open in a terminal, with the folder each is working in.

    Only a process attached to a terminal counts: that is a session a person has open. Background
    servers that editor extensions start for Codex have no terminal and sit in the root folder, so
    they are not sessions, and neither is anything whose folder is too wide to be a project.
    """
    processes = _list_processes() if processes is None else processes
    cwd_of = cwd_of or _process_cwd
    mine = os.getpid()
    found: dict[tuple[str, str], RunningSession] = {}
    for pid, tty, elapsed, command in processes:
        agent = _program_agent(command)
        if agent is None or pid == mine or tty in ("??", "?", "-", ""):
            continue
        path = cwd_of(pid)
        if not path or not os.path.isabs(path) or not os.path.isdir(path):
            continue
        real = os.path.realpath(path)
        if is_too_wide(real):
            continue
        age = _elapsed_s(elapsed)
        known = found.get((agent, real))
        if known is None or age < known.started_ago_s:
            found[(agent, real)] = RunningSession(agent, real, os.path.basename(real.rstrip(os.sep)) or real, age)
    return sorted(found.values(), key=lambda r: (r.started_ago_s, r.name.lower()))


class LocalDetector:
    """What this machine can run and where. Cached briefly so the picker is instant, refreshed on demand."""

    def __init__(self, home: Path | None = None, clock=time.time) -> None:  # noqa: ANN001
        self.home = home
        self.clock = clock
        self._cached: LocalInfo | None = None
        self._lock = threading.Lock()

    def detect(self, refresh: bool = False) -> LocalInfo:
        with self._lock:
            now = self.clock()
            if not refresh and self._cached and now - self._cached.checked_at / 1000 < CACHE_S:
                return self._cached
            agents = [probe_agent(a) for a in AGENTS]
            installed = {a.id for a in agents if a.installed}
            spaces = [w for w in find_workspaces(self.home)]
            for w in spaces:
                w.seen_by = [a for a in w.seen_by if a in installed]
            running = [r for r in find_running() if r.agent in installed]
            self._cached = LocalInfo(agents, spaces, int(now * 1000), running)
            return self._cached


def run_choice_error(choice: Any, detector: LocalDetector) -> str | None:
    """Why a one-off choice of agent, folder and mode cannot be run, or None."""
    if not isinstance(choice, dict):
        return "choose an agent and a folder"
    extra = set(choice) - {"agent", "cwd", "mode", "model", "interactive"}
    if extra:
        return f"unknown fields: {sorted(extra)}"
    spec = {k: choice[k] for k in ("agent", "cwd", "mode", "model", "interactive") if choice.get(k) is not None}
    problem = validate_spec("agent", spec)
    if problem:
        return problem
    if spec.get("interactive") and not terminal_supported():
        return "opening a terminal window is only supported on macOS for now"
    info = {a.id: a for a in detector.detect().agents}
    if not info.get(spec["agent"], LocalAgentInfo("", "", False)).installed:
        return f"{LABELS[spec['agent']]} is not installed on this machine"
    return None


def executor_for_choice(store: Store, owner: str, choice: dict[str, Any]) -> Executor:
    """The hidden executor behind a one-off run, one per owner, agent, folder and mode.

    It carries `auto`, so it never shows in the person's own list of registered employees, and
    running the same choice again reuses it, so the attempt history of a task stays in one place.
    """
    spec: dict[str, Any] = {"agent": choice["agent"], "cwd": os.path.realpath(choice["cwd"]), "auto": True}
    spec["mode"] = choice.get("mode") or "read"
    if choice.get("model"):
        spec["model"] = choice["model"]
    if choice.get("interactive"):
        spec["interactive"] = True
    key = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()[:12]
    name = f"auto:{key}"
    for e in store.list_executors(owner=owner):
        if e.name == name and e.spec == spec:
            return e
    return store.save_executor(Executor(owner_user_id=owner, name=name, kind="agent", spec=spec))
