from __future__ import annotations

from typing import Protocol

from .models import Intake


class SourceAdapter(Protocol):
    """A way of noticing requirements (DCP, IM, doc changes...). Pulls and returns new intakes."""

    name: str

    def poll(self) -> list[Intake]: ...


class SourceRegistry:
    """Slots for perception channels. Nothing is registered by default: manual/HTTP intake only."""

    def __init__(self) -> None:
        self._adapters: dict[str, SourceAdapter] = {}

    def register(self, adapter: SourceAdapter) -> None:
        if adapter.name in self._adapters:
            raise ValueError(f"source {adapter.name!r} is already registered")
        self._adapters[adapter.name] = adapter

    def names(self) -> list[str]:
        return sorted(self._adapters)

    def get(self, name: str) -> SourceAdapter | None:
        return self._adapters.get(name)
