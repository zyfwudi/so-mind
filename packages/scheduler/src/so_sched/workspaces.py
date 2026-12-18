from __future__ import annotations

import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from .plan import clean_workspace

# Mirrors resolveWorkspace in packages/agent/src/env.ts, so the key a person picks here is the very
# key the memory agent tags their sessions with. A folder with no git remote has no key: the agent
# falls back to a hash of its path, which this side cannot promise to reproduce.

_SCP = re.compile(r"^(?:[^@\s/]+@)?([^:/\s]+):(?!//)(.+)$")
_DRIVE = re.compile(r"^[a-z]:[\\/]", re.I)
_SECTION = re.compile(r"^\s*\[(.+?)\]\s*$")
_REMOTE = re.compile(r'^remote\s+"(.+)"$')
_URL = re.compile(r"^\s*url\s*=\s*(.+?)\s*$")
MAX_CONFIG_BYTES = 1_000_000


def normalize_remote_url(url: str) -> str | None:
    """`host/owner/repo` for a git remote, lower-cased, without credentials; None when it names no host."""
    raw = url.strip()
    scp = _SCP.match(raw)
    if scp and scp.group(1) and not _DRIVE.match(raw):
        host, path = scp.group(1), scp.group(2)
    else:
        try:
            parts = urlsplit(raw)
            host, path = parts.hostname or "", parts.path
        except ValueError:
            return None
        if not parts.scheme:
            return None
    repo = re.sub(r"\.git$", "", path.strip("/"), flags=re.I)
    if not host or not repo:
        return None
    return f"{host}/{repo}".lower()


def remote_url_from_git_config(text: str) -> str | None:
    """The `url` of `origin`, else the first remote, from a git config file's text."""
    urls: dict[str, str] = {}
    remote: str | None = None
    for line in text.splitlines():
        section = _SECTION.match(line)
        if section:
            found = _REMOTE.match(section.group(1))
            remote = found.group(1) if found else None
            continue
        kv = _URL.match(line)
        if remote is not None and kv and remote not in urls:
            urls[remote] = kv.group(1)
    return urls.get("origin") or next(iter(urls.values()), None)


def project_root(path: str) -> str | None:
    """The nearest folder, itself or above, that holds a `.git` entry."""
    try:
        here = Path(os.path.realpath(path))
    except OSError:
        return None
    for folder in (here, *here.parents):
        if (folder / ".git").exists():
            return str(folder)
    return None


def _git_config_path(root: str) -> Path | None:
    dot_git = Path(root) / ".git"
    git_dir = dot_git
    try:
        if dot_git.is_file():
            pointer = re.search(r"^gitdir:\s*(.+?)\s*$", dot_git.read_text("utf-8", "replace"), re.M)
            if pointer:
                git_dir = (Path(root) / pointer.group(1)).resolve()
        common = git_dir / "commondir"
        if common.is_file():
            git_dir = (git_dir / common.read_text("utf-8").strip()).resolve()
    except OSError:
        return None
    config = git_dir / "config"
    return config if config.is_file() else None


def workspace_key(folder: str) -> str | None:
    """The stable project key for a folder, or None when it has no git remote to name one."""
    root = project_root(folder)
    config = _git_config_path(root) if root else None
    if config is None:
        return None
    try:
        if config.stat().st_size > MAX_CONFIG_BYTES:
            return None
        url = remote_url_from_git_config(config.read_text("utf-8", "replace"))
    except OSError:
        return None
    key = normalize_remote_url(url) if url else None
    if key is None:
        return None
    try:
        return clean_workspace({"key": key})["key"]
    except ValueError:
        return None


def list_projects(sched, user: str, detector, *, local: bool) -> list[dict]:
    """Projects a person can attach to a requirement: those their own tasks already name, then the
    git-backed folders this machine knows. Only keys and labels leave here, never a folder path."""
    found: dict[str, dict] = {}
    for asg in sched.store.todos(user, statuses=("assigned", "claimed")):
        task = sched.store.get_task(asg.task_id)
        ws = task.metadata.get("workspace") if task else None
        if isinstance(ws, dict) and isinstance(ws.get("key"), str):
            row = found.setdefault(ws["key"], {"key": ws["key"], "label": ws.get("label") or ws["key"], "from": []})
            if "tasks" not in row["from"]:
                row["from"].append("tasks")
    if local:
        for folder in detector.detect().workspaces:
            key = workspace_key(folder.path)
            if key:
                row = found.setdefault(key, {"key": key, "label": key.rsplit("/", 1)[-1], "from": []})
                if "this machine" not in row["from"]:
                    row["from"].append("this machine")
    return sorted(found.values(), key=lambda r: (len(r["from"]) == 1, r["label"].lower()))
