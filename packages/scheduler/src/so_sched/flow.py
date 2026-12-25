"""Graph-driven coordination, not a new agent runtime.

The event consumer commits readiness and acks atomically. Planning and actual
execution are separate, retryable work outside DB transactions. Only explicitly
armed, owned executors may be launched; a lost attempt always needs a person.
"""
from __future__ import annotations

import logging
import threading

from .dispatch import Dispatcher
from .memory_client import MemoryUnavailable
from .pull import missing_grants
from .service import Conflict, Scheduler

log = logging.getLogger(__name__)


class FlowRuntime:
    def __init__(self, scheduler: Scheduler, dispatcher: Dispatcher, *, allow_launch: bool = False):
        self.s = scheduler
        self.dispatcher = dispatcher
        self.events = scheduler.store.events
        self.allow_launch = allow_launch

    def _project(self, event: dict) -> None:
        if event["schema_version"] != 1:
            raise ValueError("unsupported event version")
        if event["type"] == "task.ready":
            return  # notification, never a new scheduling decision
        intake_id = event["intake_id"]
        intake = self.s.store.get_intake(intake_id)
        if intake and event["type"] in ("requirement.received", "graph.reconcile"):
            if intake.metadata.get("event_plan") is True:
                self.events.enqueue_plan(intake_id)
        # Re-evaluate the actual graph, not a potentially stale event payload.
        for task in self.s.store.list_tasks(intake_id=intake_id, limit=100_000):
            if task.metadata.get("container"):
                continue
            blockers = self.s.blockers(task)
            plan = task.metadata.get("run_plan")
            auto = bool(isinstance(plan, dict) and plan.get("kind") == "executor"
                        and plan.get("auto") is True and not self.s.store.list_dispatches(task_id=task.id))
            if task.status != "assigned":
                state = task.status
            elif blockers:
                state = "blocked" if any(b.dead for b in blockers) else "waiting_dependencies"
            elif task.assigned_user_id is None or self.s.store.get_assignment(task.id, task.assigned_user_id) is None:
                state = "waiting_assignment"
            elif self.s.store.task_grants_pending(task.id, task.assigned_user_id):
                state = "waiting_consent"
            else:
                state = "ready"
            self.events.project(task, state, [b.task_id for b in blockers], auto, event["event_id"])

    def _plan_once(self) -> None:
        intake_id = self.events.claim_plan()
        if not intake_id:
            return
        try:
            intake = self.s.store.get_intake(intake_id)
            if intake and intake.metadata.get("event_plan") is True and not self.s.store.list_tasks(intake_id=intake_id):
                # Optional memory recall under the submitter's own identity. Never as an administrator.
                member = self.s.store.get_member(intake.created_by or "")
                context: list[str] = []
                if self.s.memory is not None and member is not None:
                    hits = self.s.memory.recall(intake.content, as_member=member, k=10)
                    budget = 2500
                    for h in hits:
                        if h.token_count > budget:
                            continue
                        context.append(h.snippet[:4000])
                        budget -= max(0, h.token_count)
                # Planning may call a model; neither an event transaction nor a DB lock is held.
                self.s.split_intake(intake_id, context)
            self.events.settle_plan(intake_id, True)
        except Exception:
            self.events.settle_plan(intake_id, False)

    def _start_ready(self, task_id: str) -> None:
        task = self.s.store.get_task(task_id)
        if not task or task.status != "assigned" or not task.assigned_user_id:
            return
        plan = task.metadata.get("run_plan")
        if not isinstance(plan, dict) or plan.get("kind") != "executor" or plan.get("auto") is not True:
            return
        # Readiness is a hint. Always validate the latest authoritative state before a side effect.
        if self.s.blockers(task) or self.s.store.list_dispatches(task_id=task_id):
            return
        member = self.s.store.get_member(task.assigned_user_id)
        executor = self.s.store.get_executor(plan.get("executor_id", ""))
        if member is None or executor is None or executor.owner_user_id != member.user_id or executor.spec.get("interactive"):
            self.events.defer(task_id, "registered executor required")
            return
        if self.s.memory is None:
            self.events.defer(task_id, "memory service required for automatic flow")
            return
        try:
            # Refresh consent requests; a scheduler grant status alone never gives memory access.
            missing = missing_grants(self.s.memory, task, member, self.s.store.list_members())
            if missing:
                for grant in missing:
                    self.s.store.add_grant(grant)
                self.events.defer(task_id, "memory consent required")
                return
            if self.s.store.task_grants_pending(task_id, member.user_id):
                self.events.defer(task_id, "memory consent required")
                return
            # Resolve the task-specific context chain at the handoff boundary using the assignee's ACL.
            # Do not persist the snippets here. Native agents pull again just before launch.
            self.s.pull(task_id, user_id=member.user_id)
            self.dispatcher.dispatch(task_id, executor.id, by=member.user_id, automatic=True)
        except MemoryUnavailable:
            self.events.defer(task_id, "memory service unavailable")
        except Conflict:
            self.events.defer(task_id, "execution gate not ready")
        except Exception:
            self.events.defer(task_id, "automatic handoff unavailable")

    def relay_tick(self) -> None:
        self.events.relay()
        for _ in range(100):
            if not self.events.consume_one(self._project):
                break
    def launch_tick(self) -> None:
        if self.allow_launch:
            for task_id in self.events.candidates():
                self._start_ready(task_id)


    def tick(self) -> None:
        """Deterministic one-cycle entry point for tests and local integrations."""
        self.relay_tick()
        self._plan_once()
        self.launch_tick()


def start_flow(runtime: FlowRuntime, interval_s: float = 0.5) -> threading.Event:
    """Resident loop, independent of request threads; idle agents consume no model tokens."""
    stop = threading.Event()
    runtime.events.seed()

    def loop(action) -> None:
        while not stop.is_set():
            try:
                action()
            except Exception:
                # Never emit arbitrary exception contents: workflow inputs can be private.
                log.warning("event flow tick failed; will retry")
            stop.wait(interval_s)

    for name, action in (("event-relay", runtime.relay_tick), ("event-planning", runtime._plan_once),
                         ("event-handoff", runtime.launch_tick)):
        threading.Thread(target=loop, args=(action,), name=name, daemon=True).start()
    return stop
