from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from functools import wraps

from .agents import find_cli
from .analyzer import (
    ANALYSIS_TIMEOUT_S,
    MAX_ANSWER_CHARS,
    AgentAnalysisRunner,
    Analysis,
    AnalysisError,
    analysis_from_data,
    analyze,
    build_agent_prompt,
    parse_analysis,
)
from .executors import validate_spec
from .llm import LLMClient
from .memory_client import MemoryClient, MemoryUnavailable
from .models import (
    Assignment,
    Intake,
    Member,
    Recommendation,
    Task,
    new_id,
    now_ms,
)
from .plan import clean_plan, clean_run_plan, clean_workspace, memory_options
from .planner import MAX_PLAN_SUBTASKS, Planner, max_calls_from_env
from .pull import MemoryPack, build_pack, find_missing_grants, missing_grants, query_for
from .recommender import recommend
from .splitter import MAX_SUBTASKS, SplitPlan, split
from .states import IllegalTransition, transition
from .store import Store

TERMINAL = ("done", "rejected", "cancelled")
# Where a task keeps the memory chain its assignee reads through.
MEMORY_PLAN_KEY = "memory_plan"
RUN_PLAN_KEY = "run_plan"
WORKSPACE_KEY = "workspace"
# A running analysis older than this is presumed lost with its process, so a new one may start.
STALE_MS = (ANALYSIS_TIMEOUT_S + 60) * 1000


def _with_acceptance(description: str, acceptance: list[str]) -> str:
    if not acceptance:
        return description
    return description.rstrip() + "\n\nAcceptance:\n" + "\n".join(f"- {a}" for a in acceptance)


class _Produced:
    """A finished result that is already a dict, handed through the same path as an Analysis."""

    def __init__(self, data: dict) -> None:
        self.data = data

    def to_dict(self) -> dict:
        return self.data


class NotFound(LookupError):
    pass


class Conflict(ValueError):
    pass


@dataclass
class SplitResult:
    intake: Intake
    plan: SplitPlan
    tasks: list[Task]


@dataclass
class Blocker:
    """A task that must be done first. `dead` means it never will be: it was rejected or cancelled."""

    task_id: str
    title: str
    status: str
    dead: bool


def blocker_message(blockers: list[Blocker]) -> str:
    dead = [b for b in blockers if b.dead]
    if dead:
        names = ", ".join(f"'{b.title}' ({b.status})" for b in dead)
        return f"a task it depends on will never finish: {names}; hand this task to a person (reassign)"
    return "waiting for: " + ", ".join(f"'{b.title}' ({b.status})" for b in blockers)


def _atomic(method):
    """State transitions and their outbox events share the authoritative Store transaction."""
    @wraps(method)
    def wrapped(self, *args, **kwargs):
        with self.store.atomic():
            return method(self, *args, **kwargs)
    return wrapped


class Scheduler:
    """Orchestrates intake -> split -> confirm -> claim -> complete. All state lives in the Store."""

    def __init__(
        self,
        store: Store,
        llm: LLMClient | None = None,
        memory: MemoryClient | None = None,
        *,
        auto_dispatch: bool = False,
        auto_threshold: float = 0.8,
    ) -> None:
        self.store = store
        self.llm = llm
        self.memory = memory
        # Off by default: a person confirms every task unless this is switched on.
        self.auto_dispatch = auto_dispatch
        self.auto_threshold = auto_threshold
        # Set by `serve` on the local profile only; without it an analysis can never start a program.
        self.agent_runner: AgentAnalysisRunner | None = None
        self._analysis_lock = threading.Lock()

    # intake ------------------------------------------------------------------

    def submit(
        self,
        content: str,
        *,
        source_type: str = "manual",
        source_id: str | None = None,
        created_by: str | None = None,
        metadata: dict | None = None,
        event_plan: bool = False,
    ) -> tuple[Intake, bool]:
        if not content.strip():
            raise ValueError("content must not be empty")
        meta = dict(metadata or {})
        # Reserved execution policy, never inherited from arbitrary metadata.
        meta.pop("event_plan", None)
        if event_plan:
            meta["event_plan"] = True
        return self.store.add_intake(
            Intake(
                content=content.strip(),
                source_type=source_type,
                source_id=source_id,
                created_by=created_by,
                metadata=meta,
            )
        )

    def split_intake(self, intake_id: str, context: list[str] | None = None) -> SplitResult:
        """Turn an intake into tasks awaiting confirmation. Idempotent: re-splitting returns them."""
        intake = self.store.get_intake(intake_id)
        if intake is None:
            raise NotFound(f"unknown intake {intake_id}")
        existing = self.store.list_tasks(intake_id=intake_id)
        if existing:
            return SplitResult(intake, SplitPlan(bool(len(existing) > 1), "already split"), existing)

        # A finished analysis already holds the plan the person looked at; splitting must not ask again.
        analysis = self._ready_analysis(intake)
        plan = analysis.plan if analysis else split(self.llm, intake.content, context)
        title = intake.content.splitlines()[0][:80]
        if not plan.needs_split:
            task = Task(
                intake_id=intake.id,
                title=title,
                description=_with_acceptance(intake.content, analysis.acceptance if analysis else []),
                reason=plan.reason or "kept as one task",
                metadata={"degraded": plan.degraded},
            )
            project = self._project_of(intake)
            if project:
                task.metadata[WORKSPACE_KEY] = project
            self._recommend(task, persist=False)
            with self.store.atomic():
                existing = self.store.list_tasks(intake_id=intake_id)
                if existing:
                    return SplitResult(intake, SplitPlan(bool(len(existing) > 1), "already split"), existing)
                if self.store.get_intake(intake_id) is None:
                    raise NotFound(f"unknown intake {intake_id}")
                self.store.save_task(task)
            # Only a small requirement, split cleanly by a working LLM, may skip the confirmation.
            if not plan.degraded:
                self._maybe_auto_dispatch(task)
                # confirm() works on a fresh copy from the store, so hand back that one.
                task = self.store.get_task(task.id) or task
            return SplitResult(intake, plan, [task])

        project = self._project_of(intake)
        parent = Task(
            intake_id=intake.id,
            title=title,
            description=intake.content,
            reason=f"split into {len(plan.subtasks)} subtasks: {plan.reason}",
            metadata={"container": True},
        )
        transition(parent, "assigned", parent.reason)
        tasks = [parent]
        ids: dict[str, str] = {}
        for draft in plan.subtasks:
            child = Task(
                intake_id=intake.id,
                parent_task_id=parent.id,
                title=draft.title,
                description=_with_acceptance(draft.description, draft.acceptance),
                reason="proposed by split, waiting for confirmation",
            )
            # Drafts only name earlier drafts, so every dependency already has an id here.
            if draft.depends_on:
                child.metadata["depends_on"] = [ids[k] for k in draft.depends_on]
            ids[draft.key or child.id] = child.id
            if project:
                child.metadata[WORKSPACE_KEY] = project
            if draft.suggested:
                # The planner already matched people to this subtask; recalling again would only repeat it.
                child.recommendations = self._recommendations(draft.suggested)
                child.metadata["recommendation_note"] = "suggested by the planner when it was made"
            else:
                self._recommend(child, persist=False)
            tasks.append(child)
        with self.store.atomic():
            existing = self.store.list_tasks(intake_id=intake_id)
            if existing:
                return SplitResult(intake, SplitPlan(bool(len(existing) > 1), "already split"), existing)
            if self.store.get_intake(intake_id) is None:
                raise NotFound(f"unknown intake {intake_id}")
            for task in tasks:
                self.store.save_task(task)
        return SplitResult(intake, plan, tasks)

    # analysis ----------------------------------------------------------------

    def analyze_intake(
        self,
        intake_id: str,
        *,
        mode: str,
        by: str,
        answers: str = "",
        agent: str | None = None,
        cwd: str | None = None,
        workspace: str | None = None,
    ) -> dict:
        """Analyse a requirement before it is split. The person picks how, nothing runs by itself.

        `quick` is one LLM call and returns when done. `agent` starts a read-only coding agent in the
        background. `plan` runs the team planner in the background, optionally for one project and with a
        read-only agent on hand for code questions. Poll the intake's `analysis` until its status leaves
        `running`; a planner writes each finished role into `trace` as it goes.
        """
        intake = self.store.get_intake(intake_id)
        if intake is None:
            raise NotFound(f"unknown intake {intake_id}")
        if self.store.list_tasks(intake_id=intake_id):
            raise Conflict("this requirement is already split; analysis is closed")
        if mode not in ("quick", "agent", "plan"):
            raise ValueError("mode must be quick, agent or plan")
        answers = answers.strip()
        if len(answers) > MAX_ANSWER_CHARS:
            raise ValueError(f"answers are limited to {MAX_ANSWER_CHARS} characters")
        folder = ""
        project: str | None = None
        if mode in ("quick", "plan"):
            if self.llm is None:
                raise Conflict(f"no LLM is configured for {mode} analysis (set SO_SCHED_LLM=gateway)")
            if mode == "plan":
                if workspace:
                    project = clean_workspace({"key": workspace})["key"]  # a project key, never a path
                elif isinstance(intake.metadata.get(WORKSPACE_KEY), dict):
                    project = intake.metadata[WORKSPACE_KEY].get("key")
                if agent or cwd:
                    cwd = self.check_agent_folder(agent, cwd)
                    folder = os.path.basename(cwd)
        else:
            cwd = self.check_agent_folder(agent, cwd)
            folder = os.path.basename(cwd)

        started = now_ms()
        with self._analysis_lock:
            current = (self.store.get_intake(intake_id) or intake).metadata.get("analysis")
            if isinstance(current, dict) and current.get("status") == "running" and started - int(current.get("started_at", 0)) < STALE_MS:
                raise Conflict("an analysis of this requirement is already running")
            state = {
                "mode": mode,
                "status": "running",
                "started_at": started,
                "by": by,
                "answers": answers,
                **({"agent": agent, "folder": folder} if folder else {}),
                **({"workspace": project, "trace": [], "budget": max_calls_from_env()} if mode == "plan" else {}),
            }
            self.store.update_intake_metadata(intake_id, {"analysis": state})

        if mode == "plan":
            # Read what was accepted before the thread starts: a fast model could finish first.
            accepted = dict(self.store.get_intake(intake_id).metadata["analysis"])  # type: ignore[union-attr]
            threading.Thread(
                target=self._run_planner,
                args=(intake, state, by, answers, project, agent if folder else None, str(cwd) if folder else None),
                daemon=True,
            ).start()
            return accepted

        context, note = self._context_for(intake, by)
        state["context_count"] = len(context)
        if mode == "agent":
            threading.Thread(
                target=self._run_agent_analysis,
                args=(intake, state, str(agent), str(cwd), context, note),
                daemon=True,
            ).start()
        else:
            self._finish_analysis(intake, state, lambda: analyze(self.llm, intake.content, context, answers))  # type: ignore[arg-type]
        return self.store.get_intake(intake_id).metadata["analysis"]  # type: ignore[union-attr]

    def check_agent_folder(self, agent: str | None, cwd: str | None) -> str:
        """The real path a read-only agent may be started in, or why it may not. Same rules as a task."""
        if self.agent_runner is None:
            raise Conflict("this scheduler does not run programs on its machine")
        problem = validate_spec("agent", {"agent": agent, "cwd": cwd, "mode": "read", "auto": True})
        if problem:
            raise ValueError(problem)
        if find_cli(str(agent)) is None:
            raise Conflict(f"{agent} is not installed on this machine")
        return os.path.realpath(str(cwd))

    def _run_planner(
        self, intake: Intake, state: dict, by: str, answers: str, project: str | None, agent: str | None, cwd: str | None
    ) -> None:
        """Run the team planner on its own thread. Each finished role is written to the intake as it ends."""
        def sink(trace: list[dict]) -> None:
            with self._analysis_lock:
                current = (self.store.get_intake(intake.id) or intake).metadata.get("analysis")
                if isinstance(current, dict) and current.get("started_at") == state["started_at"]:
                    self.store.update_intake_metadata(intake.id, {"analysis": {**current, "trace": trace}})

        read_code = (lambda prompt: self.agent_runner(agent, cwd, prompt)) if (agent and cwd and self.agent_runner) else None  # type: ignore[misc]

        def produce():  # noqa: ANN202
            planner = Planner(
                self.llm, self.store, self.memory, max_calls=state["budget"], read_code=read_code, sink=sink
            )
            result = planner.run(intake.content, requester=self.store.get_member(by), workspace=project, answers=answers)
            return _Produced(result.to_dict())

        self._finish_analysis(intake, state, produce)

    def _run_agent_analysis(self, intake: Intake, state: dict, agent: str, cwd: str, context: list[str], note: str) -> None:
        prompt = build_agent_prompt(intake.content, state["answers"], context, note)
        self._finish_analysis(intake, state, lambda: parse_analysis(self.agent_runner(agent, cwd, prompt)))  # type: ignore[misc]

    def _finish_analysis(self, intake: Intake, state: dict, produce) -> None:  # noqa: ANN001
        """Run `produce`, then record its result or a short error, unless a newer analysis took over."""
        try:
            result = produce().to_dict()
            patch = {**state, "status": "ready", "result": result, "finished_at": now_ms()}
            patch.pop("trace", None)  # the finished result carries its own trace
        except AnalysisError as exc:
            patch = {**state, "status": "failed", "error": str(exc)[:300], "finished_at": now_ms()}
        except Exception:  # noqa: BLE001 - a runner bug must not leave the requirement stuck on "running"
            patch = {**state, "status": "failed", "error": "the analysis could not be completed", "finished_at": now_ms()}
        with self._analysis_lock:
            latest = self.store.get_intake(intake.id)
            current = latest.metadata.get("analysis") if latest else None
            if isinstance(current, dict) and current.get("started_at") == state["started_at"]:
                self.store.update_intake_metadata(intake.id, {"analysis": patch})

    def _context_for(self, intake: Intake, by: str) -> tuple[list[str], str]:
        """What the requester can read about this requirement, as them. Never blocks the analysis."""
        none = "No memory could be read for this requirement. Analyse from the text alone and say so."
        member = self.store.get_member(by)
        if self.memory is None or member is None:
            return [], none
        try:
            hits = self.memory.recall(intake.content, as_member=member, k=8)
        except MemoryUnavailable:
            return [], none
        return [f"{h.title or h.id}: {h.snippet}" for h in hits], none

    @staticmethod
    def _ready_analysis(intake: Intake) -> Analysis | None:
        state = intake.metadata.get("analysis")
        if not isinstance(state, dict) or state.get("status") != "ready" or not isinstance(state.get("result"), dict):
            return None
        planned = state["result"].get("mode") == "plan"
        try:
            # A planner's result was written by this scheduler, so its code-made suggestions may be read back.
            return analysis_from_data(
                state["result"], max_subtasks=MAX_PLAN_SUBTASKS if planned else MAX_SUBTASKS, trusted=planned
            )
        except AnalysisError:
            return None

    @staticmethod
    def _project_of(intake: Intake) -> dict | None:
        """The project chosen for this requirement, from the plan or from submission."""
        state = intake.metadata.get("analysis")
        key = state.get("workspace") if isinstance(state, dict) else None
        if not isinstance(key, str):
            ws = intake.metadata.get(WORKSPACE_KEY)
            key = ws.get("key") if isinstance(ws, dict) else None
        try:
            return clean_workspace({"key": key}) if isinstance(key, str) and key else None
        except ValueError:
            return None

    @staticmethod
    def _recommendations(suggested: list[dict]) -> list[Recommendation]:
        return [Recommendation(c["user_id"], c["reason"], c["confidence"], c["memory_ids"]) for c in suggested]

    # decisions ---------------------------------------------------------------

    def confirm(
        self,
        task_id: str,
        *,
        confirmed_by: str,
        assignee: str,
        reason: str = "",
        auto: bool = False,
        workspace: dict | None = None,
    ) -> Task:
        """A person accepts the proposal and names who does it. Nothing is assigned without this."""
        with self.store.atomic():
            task = self._task(task_id)
            self._not_container(task)
            if self.store.get_member(assignee) is None:
                raise Conflict(f"{assignee} is not a registered member")
            if not confirmed_by.strip():
                raise ValueError("confirmed_by must not be empty")
            transition(task, "assigned", reason or f"confirmed by {confirmed_by}, assigned to {assignee}")
            task.assigned_user_id = assignee
            task.confirmed_by = confirmed_by
            task.auto_dispatch = auto
            task.confirmed_at = now_ms()
            task.memory_task_id = task.memory_task_id or new_id("mtask")
            if workspace is not None:
                task.metadata[WORKSPACE_KEY] = clean_workspace(workspace)
            self.store.save_task(task)
            self.store.save_assignment(
                Assignment(
                    task_id=task.id,
                    assigned_to=assignee,
                    status="assigned",
                    reason=task.reason,
                    confirmed_at=task.confirmed_at,
                )
            )
        self._request_grants(task)
        return task

    @_atomic
    def reject(self, task_id: str, *, by: str, reason: str) -> Task:
        task = self._task(task_id)
        transition(task, "rejected", f"rejected by {by}: {reason}")
        self.store.save_task(task)
        self.store.delete_assignments(task.id)
        self._rollup(task)
        return task

    @_atomic
    def cancel(self, task_id: str, *, by: str, reason: str) -> Task:
        task = self._task(task_id)
        transition(task, "cancelled", f"cancelled by {by}: {reason}")
        self.store.save_task(task)
        self.store.delete_assignments(task.id)
        self._rollup(task)
        return task

    @_atomic
    def reassign(self, task_id: str, *, by: str, assignee: str, reason: str = "") -> Task:
        """Move an assigned task to someone else. Only before work was claimed."""
        task = self._task(task_id)
        if task.status != "assigned":
            raise IllegalTransition(f"only an assigned task can be reassigned, this one is {task.status}")
        if self.store.get_member(assignee) is None:
            raise Conflict(f"{assignee} is not a registered member")
        self.store.delete_assignments(task.id)
        task.assigned_user_id = assignee
        task.metadata.pop(RUN_PLAN_KEY, None)
        task.reason = reason or f"reassigned by {by} to {assignee}"
        task.updated_at = now_ms()
        self.store.save_task(task)
        self.store.save_assignment(
            Assignment(task_id=task.id, assigned_to=assignee, status="assigned", reason=task.reason)
        )
        return task

    # execution ---------------------------------------------------------------

    @_atomic
    def claim(self, task_id: str, *, user_id: str) -> Task:
        task = self._task(task_id)
        asg = self.store.get_assignment(task.id, user_id)
        if asg is None or task.assigned_user_id != user_id:
            raise Conflict(f"task {task.id} is not assigned to {user_id}")
        waiting = self.blockers(task)
        if waiting:
            raise Conflict(blocker_message(waiting))
        transition(task, "claimed", f"claimed by {user_id}")
        self.store.save_task(task)
        asg.status = "claimed"
        asg.claimed_at = now_ms()
        self.store.save_assignment(asg)
        return task

    @_atomic
    def start_run(self, task_id: str, *, user_id: str) -> Task:
        """Claim and start in one step: the assignee's executor takes the task."""
        task = self.claim(task_id, user_id=user_id)
        transition(task, "running", f"{user_id}'s executor started")
        self.store.save_task(task)
        return task

    @_atomic
    def hand_over(self, task_id: str, *, reason: str) -> Task:
        """The work moved to a live session its owner sits in: running becomes claimed, still theirs."""
        task = self._task(task_id)
        if task.status != "running":
            raise IllegalTransition(f"only a running task can be handed over, this one is {task.status}")
        transition(task, "claimed", reason)
        self.store.save_task(task)
        asg = self.store.get_assignment(task.id, task.assigned_user_id or "")
        if asg is not None and asg.status != "claimed":
            asg.status = "claimed"
            asg.claimed_at = now_ms()
            self.store.save_assignment(asg)
        return task

    @_atomic
    def release(self, task_id: str, *, reason: str) -> Task:
        """Put a started task back on its assignee's todo list, e.g. after a failed attempt."""
        task = self._task(task_id)
        if task.status not in ("claimed", "running"):
            raise IllegalTransition(f"only a started task can be released, this one is {task.status}")
        if task.status == "running":
            transition(task, "claimed", reason)
        transition(task, "assigned", reason)
        self.store.save_task(task)
        asg = self.store.get_assignment(task.id, task.assigned_user_id or "")
        if asg is not None:
            asg.status = "assigned"
            asg.claimed_at = None
            self.store.save_assignment(asg)
        return task

    @_atomic
    def complete(self, task_id: str, *, user_id: str, result: str = "") -> Task:
        task = self._task(task_id)
        if task.assigned_user_id != user_id:
            raise Conflict(f"task {task.id} is not assigned to {user_id}")
        if task.status == "claimed":
            transition(task, "running", f"{user_id} started")
        transition(task, "done", f"completed by {user_id}")
        task.result = result or None
        self.store.save_task(task)
        self.store.delete_assignments(task.id)
        self._rollup(task)
        return task

    # memory ------------------------------------------------------------------

    def pull(self, task_id: str, *, user_id: str, token_budget: int | None = None) -> MemoryPack:
        """Hand the assignee the memory a task needs, as that person sees it. Raises if unavailable."""
        task = self._task(task_id)
        asg = self.store.get_assignment(task.id, user_id)
        member = self.store.get_member(user_id)
        if asg is None or task.assigned_user_id != user_id or member is None:
            raise Conflict(f"task {task.id} is not assigned to {user_id}")
        if self.memory is None:
            raise MemoryUnavailable("no memory service configured")
        sources, k, budget = memory_options(task.metadata.get(MEMORY_PLAN_KEY))
        opts: dict = {}
        if sources:
            opts["sources"] = sources
        if k:
            opts["k"] = k
        if token_budget or budget:
            opts["token_budget"] = token_budget or budget
        predecessors = []
        for dep_id in task.metadata.get("depends_on", []):
            dep = self.store.get_task(dep_id)
            if dep and dep.intake_id == task.intake_id and dep.status == "done":
                predecessors.append({"task_id": dep.id, "title": dep.title})
        pack = build_pack(self.memory, task, member, predecessors=predecessors, **opts)
        # The recall was a network call: recheck identity and state, never revive a stale assignment.
        with self.store.atomic():
            current = self._task(task.id)
            current_asg = self.store.get_assignment(task.id, user_id)
            if (current.assigned_user_id != user_id or current_asg is None or
                    current.memory_task_id != task.memory_task_id or
                    current.metadata.get(MEMORY_PLAN_KEY) != task.metadata.get(MEMORY_PLAN_KEY) or
                    current.metadata.get("depends_on") != task.metadata.get("depends_on")):
                raise Conflict("task context changed during recall; pull again")
            current_asg.pulled_at = now_ms()
            self.store.save_assignment(current_asg)
        return pack

    @_atomic
    def set_memory_plan(self, task_id: str, *, user_id: str, plan: dict | None) -> Task:
        """Choose which memory a task's assignee reads: only the assignee may, and only before it is done.

        This narrows a read; it never widens one. Who may read what stays the agent's ACL.
        """
        task = self._task(task_id)
        if task.assigned_user_id != user_id:
            raise Conflict(f"task {task.id} is not assigned to {user_id}")
        if task.status not in ("assigned", "claimed", "running"):
            raise Conflict(f"a {task.status} task cannot change its memory chain")
        if plan is None:
            task.metadata.pop(MEMORY_PLAN_KEY, None)
        else:
            task.metadata[MEMORY_PLAN_KEY] = clean_plan(plan)
        task.updated_at = now_ms()
        self.store.save_task(task)
        return task

    # collections -------------------------------------------------------------

    def create_collection(self, title: str, *, by: str, workspace: dict | None = None) -> Task:
        """A group that tasks are added to over time. It stays open until its owner closes it."""
        title = title.strip()
        if not title:
            raise ValueError("title must not be empty")
        intake, _ = self.submit(title[:200], source_type="collection", created_by=by)
        meta: dict = {"container": True, "open": True, "owner": by}
        if workspace is not None:
            meta[WORKSPACE_KEY] = clean_workspace(workspace)
        parent = Task(
            intake_id=intake.id,
            title=title[:80],
            description=title,
            reason=f"collection started by {by}",
            metadata=meta,
        )
        transition(parent, "assigned", parent.reason)
        self.store.save_task(parent)
        return parent

    def _collection(self, task_id: str, by: str) -> Task:
        parent = self._task(task_id)
        if not parent.metadata.get("container"):
            raise Conflict("only a collection can take subtasks")
        if parent.metadata.get("owner") not in (None, by):
            raise Conflict("only the owner of a collection changes it")
        if parent.status in TERMINAL:
            raise Conflict(f"this collection is {parent.status}; start a new one")
        return parent

    def add_child(
        self,
        parent_id: str,
        *,
        by: str,
        title: str,
        description: str = "",
        depends_on: list[str] | None = None,
        workspace: dict | None = None,
        assignee: str | None = None,
    ) -> Task:
        """Add a task to a collection. With an assignee it is confirmed at once, otherwise a person confirms it."""
        parent = self._collection(parent_id, by)
        title = title.strip()
        if not title:
            raise ValueError("title must not be empty")
        siblings = {t.id for t in self.store.list_tasks(parent=parent.id)}
        deps = list(dict.fromkeys(depends_on or []))
        if any(d not in siblings for d in deps):
            raise Conflict("a task can only wait for tasks in the same collection")
        child = Task(
            intake_id=parent.intake_id,
            parent_task_id=parent.id,
            title=title[:80],
            description=(description.strip() or title),
            reason=f"added to '{parent.title}' by {by}",
        )
        if deps:
            child.metadata["depends_on"] = deps
        ws = workspace if workspace is not None else parent.metadata.get(WORKSPACE_KEY)
        if ws is not None:
            child.metadata[WORKSPACE_KEY] = clean_workspace(ws)
        self._recommend(child)
        if assignee:
            return self.confirm(child.id, confirmed_by=by, assignee=assignee)
        return self.store.get_task(child.id) or child

    @_atomic
    def set_collection_open(self, task_id: str, *, by: str, open: bool) -> Task:
        parent = self._collection(task_id, by)
        parent.metadata["open"] = bool(open)
        parent.updated_at = now_ms()
        self.store.save_task(parent)
        if not open:
            children = self.store.list_tasks(parent=parent.id)
            if children:
                self._rollup(children[0])  # closing may be what finishes it
            else:
                transition(parent, "cancelled", "closed with nothing in it")
                self.store.save_task(parent)
        return self.store.get_task(parent.id) or parent

    @_atomic
    def set_depends_on(self, task_id: str, *, by: str, depends_on: list[str]) -> Task:
        """Say which tasks of the same collection this one waits for.

        Only tasks created earlier can be waited on, so a loop is impossible by construction. Only
        the collection's owner changes it, and only while neither side is finished.
        """
        task = self._task(task_id)
        if task.parent_task_id is None:
            raise Conflict("only a task in a collection can wait for another")
        parent = self._collection(task.parent_task_id, by)
        if task.status in TERMINAL:
            raise Conflict(f"a {task.status} task cannot change what it waits for")
        wanted = list(dict.fromkeys(depends_on))
        if task.id in wanted:
            raise Conflict("a task cannot wait for itself")
        # The store lists a collection in the order its tasks were added; ids are random, so they say nothing.
        order = [t.id for t in self.store.list_tasks(parent=parent.id)]
        earlier = set(order[: order.index(task.id)]) if task.id in order else set()
        if any(d not in earlier for d in wanted):
            raise Conflict("a task can only wait for tasks added to the collection before it")
        if wanted:
            task.metadata["depends_on"] = wanted
        else:
            task.metadata.pop("depends_on", None)
        task.updated_at = now_ms()
        self.store.save_task(task)
        return task

    @_atomic
    def set_workspace(self, task_id: str, *, user_id: str, workspace: dict | None) -> Task:
        """Name the project a task is about. On a collection it also fills in the subtasks that have none."""
        task = self._task(task_id)
        is_group = bool(task.metadata.get("container"))
        owner = task.metadata.get("owner") if is_group else task.assigned_user_id
        if owner not in (None, user_id):
            raise Conflict(f"task {task.id} is not yours to change")
        if is_group is False and task.assigned_user_id is None:
            raise Conflict("a task not yet assigned is changed when it is confirmed")
        if task.status in TERMINAL:
            raise Conflict(f"a {task.status} task cannot change its project")
        if workspace is None:
            task.metadata.pop(WORKSPACE_KEY, None)
        else:
            task.metadata[WORKSPACE_KEY] = clean_workspace(workspace)
        task.updated_at = now_ms()
        self.store.save_task(task)
        if is_group and workspace is not None:
            for child in self.store.list_tasks(parent=task.id):
                if WORKSPACE_KEY not in child.metadata and child.status not in TERMINAL:
                    child.metadata[WORKSPACE_KEY] = task.metadata[WORKSPACE_KEY]
                    self.store.save_task(child)
        return task

    @_atomic
    def set_run_plan(self, task_id: str, *, user_id: str, plan: dict | None) -> Task:
        """Choose who does a task. Same rules as the memory chain; nothing starts from here."""
        task = self._task(task_id)
        if task.assigned_user_id != user_id:
            raise Conflict(f"task {task.id} is not assigned to {user_id}")
        if task.status not in ("assigned", "claimed", "running"):
            raise Conflict(f"a {task.status} task cannot change who does it")
        if plan is None:
            task.metadata.pop(RUN_PLAN_KEY, None)
        else:
            clean = clean_run_plan(plan)
            if clean["kind"] == "executor":
                ex = self.store.get_executor(clean["executor_id"])
                if ex is None or ex.owner_user_id != user_id:
                    raise Conflict("that digital employee is not yours")
                if clean.get("auto") and (ex.spec.get("interactive") or ex.spec.get("auto")):
                    raise Conflict("automatic flow needs a registered non-interactive executor")
            task.metadata[RUN_PLAN_KEY] = clean
        task.updated_at = now_ms()
        self.store.save_task(task)
        return task

    def _recommend(self, task: Task, *, persist: bool = True) -> None:
        """Suggest assignees from what each member can read. Never blocks: no memory, no suggestions."""
        if self.memory is not None and not task.metadata.get("container"):
            try:
                task.recommendations = recommend(self.memory, self.store.list_members(), query_for(task))
                if not task.recommendations:
                    task.metadata["recommendation_note"] = "no member has relevant readable memory"
            except MemoryUnavailable as exc:
                task.metadata["recommendation_note"] = f"memory unavailable: {exc}"
        if persist:
            self.store.save_task(task)

    def _maybe_auto_dispatch(self, task: Task) -> None:
        """Confirm on a person's behalf only when every safety condition holds.

        Needs a confident suggestion, nothing waiting on another owner's consent, and a
        reachable memory service to prove it. Any doubt leaves the task for a human.
        """
        if not self.auto_dispatch or self.memory is None or not task.recommendations:
            return
        top = task.recommendations[0]
        if top.confidence < self.auto_threshold:
            return
        assignee = self.store.get_member(top.user_id)
        if assignee is None:
            return
        try:
            if missing_grants(self.memory, task, assignee, self.store.list_members()):
                task.metadata["auto_dispatch_note"] = "held: relevant memory needs its owner's consent"
                self.store.save_task(task)
                return
        except MemoryUnavailable:
            return
        self.confirm(
            task.id,
            confirmed_by="auto",
            auto=True,
            assignee=assignee.user_id,
            reason=f"auto-dispatched to {assignee.user_id}: {top.reason} (confidence {top.confidence})",
        )

    def _request_grants(self, task: Task) -> None:
        if self.memory is None or task.assigned_user_id is None:
            return
        assignee = self.store.get_member(task.assigned_user_id)
        if assignee is None:
            return
        try:
            find_missing_grants(self.memory, self.store, task, assignee, self.store.list_members())
        except MemoryUnavailable as exc:
            with self.store.atomic():
                current = self.store.get_task(task.id)
                if current and current.assigned_user_id == task.assigned_user_id and current.status == task.status:
                    current.metadata["grant_note"] = "memory unavailable"
                    self.store.save_task(current)

    # members -----------------------------------------------------------------

    def add_member(self, user_id: str, agent_id: str, display_name: str = "", roles: list[str] | None = None) -> Member:
        if not user_id.strip() or not agent_id.strip():
            raise ValueError("user_id and agent_id are required")
        return self.store.save_member(
            Member(user_id=user_id.strip(), agent_id=agent_id.strip(), display_name=display_name, roles=roles or [])
        )

    # internals ---------------------------------------------------------------

    def _task(self, task_id: str) -> Task:
        task = self.store.get_task(task_id)
        if task is None:
            raise NotFound(f"unknown task {task_id}")
        return task

    def blockers(self, task: Task) -> list[Blocker]:
        """The tasks `task` still waits on. Empty means it may start. Only starting is gated, never assigning."""
        out: list[Blocker] = []
        deps = task.metadata.get("depends_on")
        for dep_id in deps if isinstance(deps, list) else []:
            dep = self.store.get_task(dep_id) if isinstance(dep_id, str) else None
            if dep is None:
                out.append(Blocker(str(dep_id), "missing prerequisite", "missing", True))
                continue
            if dep.status != "done":
                out.append(Blocker(dep.id, dep.title, dep.status, dep.status in ("rejected", "cancelled")))
        return out

    @staticmethod
    def _not_container(task: Task) -> None:
        if task.metadata.get("container"):
            raise Conflict("this task only groups subtasks; confirm the subtasks instead")

    def _rollup(self, child: Task) -> None:
        """When every subtask is finished, finish the container that grouped them."""
        if child.parent_task_id is None:
            return
        parent = self.store.get_task(child.parent_task_id)
        if parent is None or parent.status in TERMINAL:
            return
        # An open collection keeps receiving tasks, so finishing the current ones does not close it.
        if parent.metadata.get("open"):
            return
        siblings = self.store.list_tasks(parent=parent.id)
        if any(s.status not in TERMINAL for s in siblings):
            return
        if any(s.status == "done" for s in siblings):
            transition(parent, "claimed", "all subtasks finished")
            transition(parent, "done", f"{sum(s.status == 'done' for s in siblings)} of {len(siblings)} subtasks done")
        else:
            transition(parent, "cancelled", "every subtask was rejected or cancelled")
        self.store.save_task(parent)
