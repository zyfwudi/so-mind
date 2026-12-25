from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import threading
from dataclasses import asdict
from typing import Any, Callable, Protocol

from .executors import DEFAULT_TIMEOUT_S, MAX_ERROR, MAX_SUMMARY, clip
from .models import Dispatch, Executor, Task, now_ms
from .pull import MemoryPack
from .service import Conflict, NotFound, Scheduler, blocker_message

# Three failed or lost attempts and the task goes back to a person; no further automatic tries.
MAX_FAILURES = 3
MAX_RUNNING_PER_OWNER = 5
LEASE_GRACE_S = 60


class Launcher(Protocol):
    """Starts an executor. Must not block: the attempt reports back through the Dispatcher."""

    def launch(self, dispatch: Dispatch, executor: Executor, task: Task, token: str) -> None: ...

    def stop(self, dispatch_id: str) -> None: ...


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def dispatch_view(d: Dispatch) -> dict[str, Any]:
    """The token hash never leaves the store."""
    out = asdict(d)
    out.pop("token_hash", None)
    return out


class Dispatcher:
    """Runs one attempt of a task on one of its assignee's own executors.

    The Dispatch decides how an attempt ended. A stale or forged report is ignored, and an
    executor that vanishes without proof of exit is `lost`, never silently retried.
    """

    def __init__(self, sched: Scheduler, launcher: Launcher | None = None, clock: Callable[[], int] = now_ms) -> None:
        self.s = sched
        self.launcher = launcher
        self.clock = clock
        self._lock = threading.RLock()

    # starting ----------------------------------------------------------------

    def dispatch(self, task_id: str, executor_id: str, *, by: str, automatic: bool = False) -> Dispatch:
        store = self.s.store
        with self._lock:
            with store.atomic():
                task = store.get_task(task_id)
                if task is None:
                    raise NotFound(f"unknown task {task_id}")
                executor = store.get_executor(executor_id)
                # Someone else's executor looks exactly like a missing one.
                if executor is None or executor.owner_user_id != by:
                    raise NotFound(f"unknown executor {executor_id}")
                if task.metadata.get("container"):
                    raise Conflict("this task only groups subtasks; dispatch the subtasks instead")
                if task.status != "assigned" or task.assigned_user_id != by:
                    raise Conflict(f"task {task.id} is not assigned to {by} or is not waiting ({task.status})")
                if self.launcher is None:
                    raise Conflict("no executor runner is running; start the scheduler with `serve`")
                waiting = self.s.blockers(task)
                if waiting:
                    raise Conflict(blocker_message(waiting))
                history = store.list_dispatches(task_id=task.id)
                if automatic:
                    plan = task.metadata.get("run_plan", {})
                    if not isinstance(plan, dict) or plan.get("kind") != "executor" or plan.get("auto") is not True or plan.get("executor_id") != executor.id:
                        raise Conflict("automatic run is no longer authorized")
                    if history:
                        raise Conflict("automatic flow never repeats an execution attempt")
                    if executor.spec.get("interactive") or executor.spec.get("auto"):
                        raise Conflict("automatic flow needs a registered non-interactive executor")
                    if store.task_grants_pending(task.id, by):
                        raise Conflict("memory consent is outstanding")
                if self._failures(history) >= MAX_FAILURES:
                    raise Conflict(f"{MAX_FAILURES} attempts failed; hand this task to a person (reassign)")
                running = [d for d in store.list_dispatches(status="running") if d.owner_user_id == by]
                if len(running) >= MAX_RUNNING_PER_OWNER:
                    raise Conflict(f"{by} already has {MAX_RUNNING_PER_OWNER} executors running")

                clash = self._editing_clash(executor, running)
                if clash:
                    raise Conflict(clash)

                token = secrets.token_urlsafe(32)
                d = Dispatch(
                    task_id=task.id,
                    executor_id=executor.id,
                    owner_user_id=by,
                    attempt=len(history) + 1,
                    retry_of=history[-1].id if history else None,
                    token_hash=_hash(token),
                    lease_until=self.clock() + self._lease_ms(executor),
                )
                task = self.s.start_run(task.id, user_id=by)
                store.save_dispatch(d)
            try:
                self.launcher.launch(d, executor, task, token)
            except Exception as exc:  # noqa: BLE001 - a launcher bug must not strand the task
                self._settle(d, "failed", error=clip(f"could not start: {type(exc).__name__}", MAX_ERROR))
            return store.get_dispatch(d.id) or d

    def stop(self, dispatch_id: str, *, by: str) -> Dispatch:
        """A person ends a running attempt. It is not a failure and does not count toward the breaker."""
        with self._lock:
            d = self.s.store.get_dispatch(dispatch_id)
            if d is None or d.owner_user_id != by:
                raise NotFound(f"unknown dispatch {dispatch_id}")
            if d.status != "running":
                raise Conflict(f"dispatch {d.id} is already {d.status}")
            if self.launcher is not None:
                try:
                    self.launcher.stop(d.id)
                except Exception:  # noqa: BLE001 - settle regardless; the lease would catch a survivor
                    pass
            self._settle(d, "cancelled", error=f"stopped by {by}")
            return self.s.store.get_dispatch(d.id) or d

    # reports -----------------------------------------------------------------

    def report(self, body: dict[str, Any]) -> dict[str, Any]:
        """An executor's callback. Needs the dispatch id, the task id and the token from launch."""
        d = self._authenticate(body["dispatch_id"], body["token"], task_id=body["task_id"])
        with self._lock:
            d = self.s.store.get_dispatch(d.id) or d
            if d.status != "running":
                return {"ok": True, "ignored": True, "reason": f"dispatch is {d.status}"}
            status = body["status"]
            if status in ("started", "progress"):
                executor = self.s.store.get_executor(d.executor_id)
                d.lease_until = self.clock() + (self._lease_ms(executor) if executor else LEASE_GRACE_S * 1000)
                self.s.store.save_dispatch(d)
                return {"ok": True, "lease_until": d.lease_until}
            if status == "completed":
                self._settle(d, "succeeded", summary=clip(body.get("summary"), MAX_SUMMARY))
            else:
                self._settle(d, "failed", error=clip(body.get("error") or "the executor reported a failure", MAX_ERROR))
            return {"ok": True, "outcome": (self.s.store.get_dispatch(d.id) or d).outcome}

    def pull(self, dispatch_id: str, token: str, budget: int | None = None) -> MemoryPack:
        """The memory a running attempt may read, as its owner sees it. Nothing is pushed to the executor."""
        d = self._authenticate(dispatch_id, token)
        if d.status != "running":
            raise Conflict(f"dispatch {d.id} is {d.status}")
        return self.s.pull(d.task_id, user_id=d.owner_user_id, token_budget=budget)

    def exited(self, dispatch_id: str, *, ok: bool, detail: str = "") -> None:
        """The runner saw the process end, which is proof it is gone. If it never reported, its exit decides."""
        with self._lock:
            d = self.s.store.get_dispatch(dispatch_id)
            if d is None or d.status != "running":
                return
            if ok:
                self._settle(d, "succeeded", summary=clip(detail, MAX_SUMMARY))
            else:
                self._settle(d, "failed", error=clip(detail or "the process exited with an error", MAX_ERROR))

    def handed_off(self, dispatch_id: str, *, ok: bool, detail: str = "") -> None:
        """A terminal window was opened (or could not be). Opening it is the end of this attempt.

        The agent now runs under its owner's eyes, so nothing here can know when the work is done.
        The task stays claimed for its owner, who marks it done; it never completes by itself.
        """
        with self._lock:
            d = self.s.store.get_dispatch(dispatch_id)
            if d is None or d.status != "running":
                return
            if not ok:
                self._settle(d, "failed", error=clip(detail, MAX_ERROR))
                return
            with self.s.store.atomic():
                d.status, d.outcome, d.lease_until = "settled", "handed_off", None  # type: ignore[assignment]
                d.summary, d.error = clip(detail, MAX_SUMMARY), None
                self.s.store.save_dispatch(d)
                task = self.s.store.get_task(d.task_id)
                if task is not None and task.status == "running":
                    self.s.hand_over(task.id, reason=f"opened in a terminal window for {d.owner_user_id} (attempt {d.attempt})")

    # leases ------------------------------------------------------------------

    def reap(self) -> list[Dispatch]:
        """Mark attempts whose lease ran out as lost. Silence is no proof the executor stopped."""
        lost: list[Dispatch] = []
        for stale in self.s.store.expired_dispatches(self.clock()):
            with self._lock:
                d = self.s.store.get_dispatch(stale.id)
                if d is None or d.status != "running" or (d.lease_until or 0) >= self.clock():
                    continue
                self._settle(
                    d, None, status="lost", error="lease expired without a report; check the executor before retrying"
                )
                lost.append(self.s.store.get_dispatch(d.id) or d)
        return lost

    # internals ---------------------------------------------------------------

    def _authenticate(self, dispatch_id: Any, token: Any, *, task_id: str | None = None) -> Dispatch:
        d = self.s.store.get_dispatch(dispatch_id) if isinstance(dispatch_id, str) else None
        ok = (
            d is not None
            and isinstance(token, str)
            and (task_id is None or d.task_id == task_id)
            and hmac.compare_digest(_hash(token), d.token_hash or "")
        )
        if not ok or d is None:
            raise NotFound("unknown dispatch")  # one answer for every kind of mismatch
        return d

    def _editing_clash(self, executor: Executor, running: list[Dispatch]) -> str | None:
        """Two agents allowed to edit the same directory would overwrite each other's work."""
        if executor.kind != "agent" or executor.spec.get("mode", "read") != "edit" or executor.spec.get("interactive"):
            return None
        here = os.path.realpath(executor.spec["cwd"])
        for other in running:
            theirs = self.s.store.get_executor(other.executor_id)
            if (
                theirs is not None
                and theirs.kind == "agent"
                and theirs.spec.get("mode", "read") == "edit"
                and os.path.realpath(theirs.spec["cwd"]) == here
            ):
                return f"{theirs.name} is already editing {here}; wait for it or stop it first"
        return None

    @staticmethod
    def _failures(history: list[Dispatch]) -> int:
        return sum(1 for d in history if d.outcome == "failed" or d.status == "lost")

    @staticmethod
    def _lease_ms(executor: Executor) -> int:
        timeout = executor.spec.get("timeout_s") if executor.kind == "command" else None
        return ((timeout or DEFAULT_TIMEOUT_S) + LEASE_GRACE_S) * 1000

    def _settle(
        self,
        d: Dispatch,
        outcome: str | None,
        *,
        status: str = "settled",
        summary: str | None = None,
        error: str | None = None,
    ) -> None:
        store = self.s.store
        with store.atomic():
            current = store.get_dispatch(d.id)
            if current is None or current.status != "running":
                return
            d = current
            d.status, d.outcome, d.lease_until = status, outcome, None  # type: ignore[assignment]
            d.summary, d.error = summary, error
            store.save_dispatch(d)
            task = store.get_task(d.task_id)
            if task is None or task.status != "running":
                return  # a person already moved it
            if outcome == "succeeded":
                self.s.complete(task.id, user_id=d.owner_user_id, result=summary or "")
                return
            reason = f"attempt {d.attempt} {'lost' if status == 'lost' else outcome}: {error or 'no detail'}"
            self.s.release(task.id, reason=reason)
            if self._failures(store.list_dispatches(task_id=task.id)) >= MAX_FAILURES:
                task = store.get_task(task.id)
                if task is not None:
                    task.metadata["circuit_broken"] = True
                    task.reason = f"{MAX_FAILURES} attempts failed; hand this task to a person"
                    store.save_task(task)
