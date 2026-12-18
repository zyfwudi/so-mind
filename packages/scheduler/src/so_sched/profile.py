from __future__ import annotations

from .env import mind_env

import os
from dataclasses import dataclass
from typing import Mapping


@dataclass(frozen=True)
class Profile:
    """Where the scheduler runs decides what it may do. Anything not named here stays off."""

    name: str
    # May this server start programs (local agents, commands) on the machine it runs on?
    programs: bool
    # Must every request carry the bearer token?
    require_token: bool


# A person's own machine: the server only answers that machine, so the agents it starts are theirs.
LOCAL = Profile("local", programs=True, require_token=False)
# A shared server: it never starts programs for callers, and nothing is open without the token.
# Running work for someone there is a separate executor kind that does not exist yet.
CLOUD = Profile("cloud", programs=False, require_token=True)


def profile_from_env(env: Mapping[str, str] | None = None) -> Profile:
    """SO_SCHED_PROFILE=local (default) or cloud. An unknown value is an error, never a guess."""
    source = os.environ if env is None else env
    value = (source.get("SO_SCHED_PROFILE") or "local").strip().lower()
    if value == "local":
        return LOCAL
    if value == "cloud":
        return CLOUD
    raise ValueError(f"SO_SCHED_PROFILE must be local or cloud, not {value!r}")


DEFAULT_PANEL_PORT = 5173


def default_origins(profile: Profile, env: Mapping[str, str] | None = None) -> tuple[str, ...]:
    """Browser origins allowed without being listed: the local panel's own, and only on the local profile.

    A browser adds Origin to every POST, so without these the panel's buttons are refused even though
    its page loads. A shared server cannot guess who its panel is, so it allows none by default and
    takes them from `--origin`. The port follows SO_MIND_PANEL_PORT, as the panel itself does.
    """
    if not profile.programs:
        return ()
    source = os.environ if env is None else env
    raw = (mind_env("SO_MIND_PANEL_PORT", env=source) or "").strip()
    port = int(raw) if raw.isdigit() and 0 < int(raw) < 65536 else DEFAULT_PANEL_PORT
    return (f"http://localhost:{port}", f"http://127.0.0.1:{port}")
