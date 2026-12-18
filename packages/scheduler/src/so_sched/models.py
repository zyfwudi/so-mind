from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Literal

TaskStatus = Literal[
    "pending_confirm", "assigned", "claimed", "running", "done", "rejected", "cancelled"
]
AssignmentStatus = Literal["pending_confirm", "assigned", "claimed"]
GrantStatus = Literal["open", "granted", "dismissed"]
ExecutorKind = Literal["command", "http", "agent"]
DispatchStatus = Literal["running", "settled", "lost"]
# handed_off: the task was opened in a terminal window for its owner, who finishes it from there.
DispatchOutcome = Literal["succeeded", "failed", "cancelled", "handed_off"]
# running: the orchestrator is still looking. open: waiting for a person. failed: it could not produce advice.
AdviceStatus = Literal["running", "open", "accepted", "dismissed", "failed"]

# Single-tenant local mode. Every row carries a tenant so the cloud profile needs no migration.
LOCAL_TENANT = "local"


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


def now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class Intake:
    content: str
    source_type: str = "manual"
    source_id: str | None = None
    created_by: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("intake"))
    created_at: int = field(default_factory=now_ms)


@dataclass
class Recommendation:
    """One suggested assignee. `reason` must cite what was found, not restate the score."""

    user_id: str
    reason: str
    confidence: float
    memory_ids: list[str] = field(default_factory=list)


@dataclass
class Task:
    intake_id: str
    title: str
    description: str
    parent_task_id: str | None = None
    status: TaskStatus = "pending_confirm"
    assigned_user_id: str | None = None
    # so-memory taskId used for the ACL `task` channel once the assignee is confirmed.
    memory_task_id: str | None = None
    recommendations: list[Recommendation] = field(default_factory=list)
    auto_dispatch: bool = False
    confirmed_by: str | None = None
    confirmed_at: int | None = None
    result: str | None = None
    reason: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("task"))
    created_at: int = field(default_factory=now_ms)
    updated_at: int = field(default_factory=now_ms)


@dataclass
class Assignment:
    task_id: str
    assigned_to: str
    status: AssignmentStatus = "pending_confirm"
    reason: str = ""
    confirmed_at: int | None = None
    claimed_at: int | None = None
    pulled_at: int | None = None
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("asgn"))
    created_at: int = field(default_factory=now_ms)
    updated_at: int = field(default_factory=now_ms)


@dataclass
class Member:
    """Maps a person to the so-memory agent whose view stands for them."""

    user_id: str
    agent_id: str
    display_name: str = ""
    roles: list[str] = field(default_factory=list)
    tenant_id: str = LOCAL_TENANT
    created_at: int = field(default_factory=now_ms)


@dataclass
class GrantRequest:
    """A memory the task needs but the assignee cannot read. Only its owner can grant it."""

    task_id: str
    memory_id: str
    owner_user_id: str
    needed_by: str
    reason: str
    status: GrantStatus = "open"
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("grant"))
    created_at: int = field(default_factory=now_ms)


@dataclass
class Executor:
    """A digital employee its owner registered. `spec` is trusted config, never task input.

    command: {"argv": [...], "cwd"?: str}. http: {"url": loopback url}.
    agent: {"agent": "claude"|"codex", "cwd": abs dir, "mode"?: "read"|"edit", "model"?: str}.
    """

    owner_user_id: str
    name: str
    kind: ExecutorKind
    spec: dict[str, Any]
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("exec"))
    created_at: int = field(default_factory=now_ms)


@dataclass
class Dispatch:
    """One attempt of a task on an executor. It alone decides whether that attempt succeeded."""

    task_id: str
    executor_id: str
    owner_user_id: str
    attempt: int = 1
    retry_of: str | None = None
    status: DispatchStatus = "running"
    outcome: DispatchOutcome | None = None
    # Only the hash is kept; the token itself exists once, in the executor's environment.
    token_hash: str | None = None
    lease_until: int | None = None
    summary: str | None = None
    error: str | None = None
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("disp"))
    created_at: int = field(default_factory=now_ms)
    updated_at: int = field(default_factory=now_ms)


@dataclass
class Advice:
    """What the orchestrator proposes for one task. It only proposes: a person accepts or dismisses it.

    `proposal` is validated JSON ({"kind": ..., ...}); `trace` lists the read-only steps behind it, so the
    reason can always be shown. Neither holds a memory's text.
    """

    task_id: str
    requested_by: str
    status: AdviceStatus = "running"
    proposal: dict[str, Any] = field(default_factory=dict)
    trace: list[dict[str, Any]] = field(default_factory=list)
    llm_calls: int = 0
    error: str | None = None
    tenant_id: str = LOCAL_TENANT
    id: str = field(default_factory=lambda: new_id("adv"))
    created_at: int = field(default_factory=now_ms)
    updated_at: int = field(default_factory=now_ms)
