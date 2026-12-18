from __future__ import annotations

from .models import Task, TaskStatus, now_ms

TRANSITIONS: dict[TaskStatus, frozenset[TaskStatus]] = {
    "pending_confirm": frozenset({"assigned", "rejected", "cancelled"}),
    "assigned": frozenset({"claimed", "pending_confirm", "cancelled"}),
    "claimed": frozenset({"running", "done", "assigned", "cancelled"}),
    "running": frozenset({"done", "claimed", "cancelled"}),
    "done": frozenset(),
    "rejected": frozenset(),
    "cancelled": frozenset(),
}


class IllegalTransition(ValueError):
    pass


def transition(task: Task, to: TaskStatus, reason: str) -> Task:
    """Move a task to `to`. A transition without a reason is refused: every change is explainable."""
    if not reason.strip():
        raise IllegalTransition("a transition needs a reason")
    if to not in TRANSITIONS[task.status]:
        raise IllegalTransition(f"{task.status} -> {to} is not allowed")
    task.status = to
    task.reason = reason
    task.updated_at = now_ms()
    return task
