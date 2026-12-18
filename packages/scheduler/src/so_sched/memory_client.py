from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Protocol

from .models import Member


class MemoryUnavailable(RuntimeError):
    """The so-memory agent could not be reached or refused the call."""


@dataclass
class Hit:
    id: str
    title: str
    snippet: str
    score: float
    token_count: int
    access_rule: str
    access_reason: str
    track: str = "episodic"
    layer: str = "L1"
    owner_user_id: str | None = None


class MemoryClient(Protocol):
    """Read-only view of so-memory. Whose view it is, is decided by `as_member`."""

    def recall(
        self,
        query: str,
        *,
        as_member: Member | None = None,
        task_id: str | None = None,
        k: int = 10,
        tracks: list[str] | None = None,
        sources: list[dict] | None = None,
    ) -> list[Hit]: ...


class HttpMemoryClient:
    """Calls POST /api/recall on the agent with the scheduler token.

    SO_MEMORY_API              default http://127.0.0.1:8787
    SO_MEMORY_SCHEDULER_TOKEN  the scheduler's own bearer token (not the panel's)
    """

    def __init__(self, base_url: str | None = None, token: str | None = None, timeout: float = 20) -> None:
        self.base_url = (base_url or os.environ.get("SO_MEMORY_API") or "http://127.0.0.1:8787").rstrip("/")
        self.token = token if token is not None else os.environ.get("SO_MEMORY_SCHEDULER_TOKEN", "")
        self.timeout = timeout

    def recall(
        self,
        query: str,
        *,
        as_member: Member | None = None,
        task_id: str | None = None,
        k: int = 10,
        tracks: list[str] | None = None,
        sources: list[dict] | None = None,
    ) -> list[Hit]:
        body: dict = {"query": query, "k": k}
        if sources:
            body["sources"] = sources
        if task_id:
            body["taskId"] = task_id
        if tracks:
            body["tracks"] = tracks
        if as_member:
            body["as"] = {
                "userId": as_member.user_id,
                "agentId": as_member.agent_id,
                "roles": as_member.roles,
            }
        headers = {"content-type": "application/json"}
        if self.token:
            headers["authorization"] = f"Bearer {self.token}"
        req = urllib.request.Request(
            f"{self.base_url}/api/recall", data=json.dumps(body).encode(), headers=headers, method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:  # noqa: S310 - operator config
                data = json.load(res)
        except urllib.error.HTTPError as e:
            raise MemoryUnavailable(f"agent answered {e.code} to recall") from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise MemoryUnavailable(f"agent unreachable: {e}") from e
        return [
            Hit(
                id=h["id"],
                title=h.get("title", ""),
                snippet=h.get("snippet", ""),
                score=float(h.get("score", 0)),
                token_count=int(h.get("tokenCount", 0)),
                access_rule=h.get("access", {}).get("rule", ""),
                access_reason=h.get("access", {}).get("reason", ""),
                track=h.get("track", "episodic"),
                layer=h.get("layer", "L1"),
                owner_user_id=h.get("ownerUserId"),
            )
            for h in data.get("hits", [])
        ]


def memory_from_env() -> MemoryClient | None:
    """The agent client when an agent address or scheduler token is configured."""
    if os.environ.get("SO_MEMORY_API") or os.environ.get("SO_MEMORY_SCHEDULER_TOKEN"):
        return HttpMemoryClient()
    return None
