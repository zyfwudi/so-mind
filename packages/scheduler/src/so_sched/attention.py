from __future__ import annotations

from dataclasses import dataclass, field

from .dispatch import MAX_FAILURES
from .executors import clip
from .service import Scheduler

MAX_ERROR_SHOWN = 200

# Why a task needs a person's eye. Each is found by plain rules: nothing here calls an LLM.
KINDS = ("circuit_broken", "last_lost", "last_failed", "dependency_dead", "dependency_ready")


@dataclass
class Signal:
    """One thing worth a look. Facts only: counts, ids, a short error, never a memory's text."""

    task_id: str
    title: str
    kind: str
    facts: dict = field(default_factory=dict)


def scan(sched: Scheduler, user: str) -> list[Signal]:
    """Tasks of `user` that stopped, failed, or became ready, most urgent first."""
    store = sched.store
    out: list[Signal] = []
    for asg in store.todos(user, statuses=("assigned", "claimed")):
        task = store.get_task(asg.task_id)
        if task is None or task.metadata.get("container"):
            continue
        history = store.list_dispatches(task_id=task.id)
        failures = sum(1 for d in history if d.outcome == "failed" or d.status == "lost")
        blockers = sched.blockers(task)

        if blockers and any(b.dead for b in blockers):
            out.append(
                Signal(task.id, task.title, "dependency_dead", {"waiting_on": [_blocker(b) for b in blockers if b.dead]})
            )
        elif task.metadata.get("circuit_broken") or failures >= MAX_FAILURES:
            out.append(Signal(task.id, task.title, "circuit_broken", _failure_facts(history, failures)))
        elif history and history[-1].status == "lost" and task.status == "assigned":
            out.append(Signal(task.id, task.title, "last_lost", _failure_facts(history, failures)))
        elif history and history[-1].outcome == "failed" and task.status == "assigned":
            out.append(Signal(task.id, task.title, "last_failed", _failure_facts(history, failures)))
        elif task.metadata.get("depends_on") and not blockers and not history and task.status == "assigned":
            out.append(Signal(task.id, task.title, "dependency_ready", {"depends_on": task.metadata["depends_on"]}))

    return sorted(out, key=lambda s: KINDS.index(s.kind))


def _blocker(b) -> dict:  # noqa: ANN001
    return {"task_id": b.task_id, "title": b.title, "status": b.status}


def _failure_facts(history, failures: int) -> dict:  # noqa: ANN001
    last = history[-1]
    return {
        "failures": failures,
        "limit": MAX_FAILURES,
        "attempts": len(history),
        "last_attempt": last.attempt,
        "last_outcome": "lost" if last.status == "lost" else last.outcome,
        "last_error": clip(last.error or "", MAX_ERROR_SHOWN),
    }
