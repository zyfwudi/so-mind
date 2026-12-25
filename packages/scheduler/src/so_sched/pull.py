from __future__ import annotations

from dataclasses import dataclass, field

from .memory_client import Hit, MemoryClient
from .models import GrantRequest, Member, Task
from .store import Store

DEFAULT_TOKEN_BUDGET = 8000


@dataclass
class ContextItem:
    id: str
    title: str
    snippet: str
    token_count: int
    score: float
    # Why the assignee may read it: the ACL rule the agent reported. Never invented here.
    reason: str


@dataclass
class MemoryPack:
    task_id: str
    memory_task_id: str | None
    items: list[ContextItem] = field(default_factory=list)
    token_used: int = 0
    token_budget: int = DEFAULT_TOKEN_BUDGET
    dropped: int = 0
    predecessor_task_ids: list[str] = field(default_factory=list)


def query_for(task: Task) -> str:
    return f"{task.title}\n{task.description}".strip()


def build_pack(
    memory: MemoryClient,
    task: Task,
    assignee: Member,
    *,
    token_budget: int = DEFAULT_TOKEN_BUDGET,
    k: int = 20,
    sources: list[dict] | None = None,
    predecessors: list[dict[str, str]] | None = None,
) -> MemoryPack:
    """Recall as the assignee, with the task id so task-bound memory opens up, then trim to budget.

    `sources` narrows the read to the task's memory chain; the agent still applies the assignee's ACL.
    """
    extra = {"sources": sources} if sources else {}
    refs = predecessors or []
    query = query_for(task)
    if refs:
        query += "\nCompleted prerequisites: " + "; ".join(p["title"] for p in refs)
    hits = memory.recall(query, as_member=assignee, task_id=task.memory_task_id, k=k, **extra)
    pack = MemoryPack(task.id, task.memory_task_id, token_budget=token_budget,
                      predecessor_task_ids=[p["task_id"] for p in refs])
    for h in sorted(hits, key=lambda x: x.score, reverse=True):
        if pack.token_used + h.token_count > token_budget:
            pack.dropped += 1
            continue
        pack.items.append(
            ContextItem(h.id, h.title, h.snippet, h.token_count, h.score, f"{h.access_rule}: {h.access_reason}")
        )
        pack.token_used += h.token_count
    return pack


def missing_grants(
    memory: MemoryClient,
    task: Task,
    assignee: Member,
    candidates: list[Member],
    *,
    k: int = 10,
) -> list[GrantRequest]:
    """Relevant memories someone else owns and the assignee cannot read. Writes nothing.

    Only an owner can widen who reads their memory, so these become requests to that owner.
    A request keeps the memory id and a reason, never its text.
    """
    query = query_for(task)
    readable = {h.id for h in memory.recall(query, as_member=assignee, task_id=task.memory_task_id, k=k * 3)}
    found: dict[tuple[str, str], GrantRequest] = {}
    for member in candidates:
        if member.user_id == assignee.user_id:
            continue
        for h in memory.recall(query, as_member=member, k=k):
            if h.access_rule != "owner" or h.id in readable:
                continue
            found.setdefault(
                (h.id, assignee.user_id),
                GrantRequest(
                    task_id=task.id,
                    memory_id=h.id,
                    owner_user_id=member.user_id,
                    needed_by=assignee.user_id,
                    reason=f"relevant to task '{task.title[:60]}' assigned to {assignee.user_id}",
                ),
            )
    return list(found.values())


def find_missing_grants(
    memory: MemoryClient,
    store: Store,
    task: Task,
    assignee: Member,
    candidates: list[Member],
    *,
    k: int = 10,
) -> list[GrantRequest]:
    """Record the missing grants as open requests. Returns only the newly created ones."""
    created: list[GrantRequest] = []
    for g in missing_grants(memory, task, assignee, candidates, k=k):
        stored, is_new = store.add_grant(g)
        if is_new:
            created.append(stored)
    return created
