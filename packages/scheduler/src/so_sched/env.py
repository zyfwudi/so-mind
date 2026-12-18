"""Compatibility for the renamed shared SoMind configuration."""
from __future__ import annotations

import os
from typing import Mapping


def mind_env(key: str, default: str | None = None, *, env: Mapping[str, str] | None = None) -> str | None:
    source = os.environ if env is None else env
    if key in source:
        return source[key]
    return source.get(key.replace("SO_MIND_", "SO_MEMORY_", 1), default)
