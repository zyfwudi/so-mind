from __future__ import annotations

import hmac
import json
import re
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

from .attention import scan
from .dispatch import Dispatcher, dispatch_view
from .executors import (
    MAX_EXECUTORS_PER_OWNER,
    public_view,
    validate_callback,
    validate_name,
    validate_spec,
)
from .local import LocalDetector, executor_for_choice, run_choice_error
from .models import Executor
from .orchestrator import accept_advice, dismiss_advice, request_advice
from .terminal import terminal_supported
from .workspaces import list_projects
from .memory_client import MemoryUnavailable
from .service import Conflict, NotFound, Scheduler
from .sources import SourceRegistry
from .states import IllegalTransition

MAX_BODY = 1_000_000
DEFAULT_PORT = 8790
# An executor holds only its dispatch token, so these two answer to that instead of the bearer token.
_DISPATCH_AUTH = (re.compile(r"/sched/executors/callback"), re.compile(r"/sched/dispatches/[^/]+/pull"))


_LOOPBACK_NAMES = frozenset({"127.0.0.1", "localhost", "::1"})


def host_allowed(header: str | None) -> bool:
    """A request must name this machine.

    A page on another site can point its own name at 127.0.0.1 (DNS rebinding) and then reach this
    server as if it were local; its Host header still carries that name, so it is refused here.
    """
    if not header:
        return True  # no browser omits Host; a bare client has nothing to rebind
    try:
        return urlparse(f"//{header}").hostname in _LOOPBACK_NAMES
    except ValueError:
        return False


def uses_dispatch_token(method: str, path: str) -> bool:
    return method == "POST" and any(r.fullmatch(path) for r in _DISPATCH_AUTH)


class BadRequest(ValueError):
    pass


class Forbidden(PermissionError):
    pass


def _task_view(s: Scheduler, task) -> dict[str, Any]:
    out = asdict(task)
    out["flow"] = s.store.events.ready_view(task.id)
    out["children"] = [c.id for c in s.store.list_tasks(parent=task.id)]
    # What it still waits on, so the card can say so before a start is refused.
    out["blocked_by"] = [asdict(b) for b in s.blockers(task)] if task.status in ("pending_confirm", "assigned") else []
    return out


def _parent_view(s: Scheduler, task) -> dict[str, Any] | None:
    """The collection a task belongs to and how far it is: counts only, so a long list stays cheap."""
    if task.parent_task_id is None:
        return None
    parent = s.store.get_task(task.parent_task_id)
    if parent is None:
        return None
    kids = s.store.list_tasks(parent=parent.id)
    return {
        "id": parent.id,
        "title": parent.title,
        "open": bool(parent.metadata.get("open")),
        "workspace": parent.metadata.get("workspace"),
        "total": len(kids),
        "done": sum(k.status == "done" for k in kids),
    }


def _last_attempt(s: Scheduler, task, who: str) -> dict[str, Any] | None:
    """The newest attempt on a task, and how many there were, so a card shows where it stands."""
    mine = [d for d in s.store.list_dispatches(task_id=task.id) if d.owner_user_id == who]
    if not mine:
        return None
    d = mine[-1]
    return {"attempt": d.attempt, "status": d.status, "outcome": d.outcome, "count": len(mine), "target": _attempt_view(s, d)["target"]}


def _attempt_view(s: Scheduler, d) -> dict[str, Any]:
    """A dispatch plus a short label of what ran it, so a history reads "claude in app (read)"."""
    out = dispatch_view(d)
    executor = s.store.get_executor(d.executor_id)
    out["target"] = public_view(executor)["target"] if executor else None
    return out


class Api:
    """Routing and identity, kept apart from the socket code so tests can call it directly."""

    def __init__(
        self,
        sched: Scheduler,
        sources: SourceRegistry | None = None,
        default_user: str | None = None,
        dispatcher: Dispatcher | None = None,
        command_executors: bool = False,
        detector: LocalDetector | None = None,
    ) -> None:
        self.s = sched
        self.sources = sources or SourceRegistry()
        self.default_user = default_user
        self.dispatcher = dispatcher or Dispatcher(sched)
        # True only where this server may start programs on its own machine (the local profile).
        # The default is closed, so a server built any other way can never run one.
        self.command_executors = command_executors
        self.detector = detector or LocalDetector()

    def user(self, header: str | None) -> str:
        who = (header or self.default_user or "").strip()
        if not who:
            raise BadRequest("no user: send X-So-Sched-User or set SO_SCHED_USER")
        return who

    def handle(self, method: str, path: str, query: dict[str, list[str]], body: dict[str, Any], user_header: str | None) -> tuple[int, Any]:
        s = self.s
        q = lambda k: (query.get(k) or [None])[0]  # noqa: E731
        route = f"{method} {path}"

        if route == "GET /sched/whoami":
            return 200, {"user": self.user(user_header), "member": _as(s.store.get_member(self.user(user_header)))}
        if route == "POST /sched/intakes":
            event_plan = body.get("event_plan", False)
            if not isinstance(event_plan, bool):
                raise BadRequest("event_plan must be boolean")
            if event_plan and not self.command_executors:
                raise Forbidden("event planning is available only in the trusted local profile")
            intake, created = s.submit(
                _str(body, "content"),
                source_type=body.get("source_type") or "manual",
                source_id=body.get("source_id"),
                created_by=self.user(user_header) if event_plan else body.get("created_by") or user_header or self.default_user,
                metadata=body.get("metadata") if isinstance(body.get("metadata"), dict) else None,
                event_plan=event_plan,
            )
            return (201 if created else 200), {"intake": asdict(intake), "created": created}
        if route == "GET /sched/intakes":
            items = s.store.list_intakes()
            if q("pending") == "1":
                done = s.store.split_intake_ids()
                items = [i for i in items if i.id not in done]
            return 200, {"items": [asdict(i) for i in items]}
        if route == "GET /sched/analysis/options":
            # Which ways of analysing a requirement this scheduler can offer, so the panel never shows a dead button.
            return 200, {
                "quick": s.llm is not None,
                "agent": s.agent_runner is not None and self.command_executors,
                "orchestrate": s.llm is not None,
                "plan": s.llm is not None,
            }
        if route == "GET /sched/workspaces":
            return 200, {"items": list_projects(s, self.user(user_header), self.detector, local=self.command_executors)}
        if route == "GET /sched/attention":
            who = self.user(user_header)
            return 200, {"user": who, "items": [asdict(x) for x in scan(s, who)]}
        if route == "GET /sched/advice":
            who = self.user(user_header)
            items = [a for a in s.store.list_advice(task_id=q("task"), status=q("status")) if a.requested_by == who]
            return 200, {"items": [asdict(a) for a in items]}
        m = re.fullmatch(r"/sched/tasks/([^/]+)/advise", path)
        if m and method == "POST":
            who = self.user(user_header)
            agent, cwd = body.get("agent"), body.get("cwd")
            if (agent or cwd) and not self.command_executors:
                raise Forbidden("this scheduler does not run programs on its machine")
            if (agent is not None and not isinstance(agent, str)) or (cwd is not None and not isinstance(cwd, str)):
                raise BadRequest("agent and cwd must be text")
            return 202, asdict(request_advice(s, m[1], by=who, agent=agent, cwd=cwd))
        m = re.fullmatch(r"/sched/advice/([^/]+)/(accept|dismiss)", path)
        if m and method == "POST":
            who = self.user(user_header)
            if m[2] == "dismiss":
                return 200, asdict(dismiss_advice(s, m[1], by=who))
            executor_id = body.get("executor_id")
            if executor_id is not None and not isinstance(executor_id, str):
                raise BadRequest("executor_id must be text")
            return 200, asdict(accept_advice(s, self.dispatcher, m[1], by=who, executor_id=executor_id))

        m = re.fullmatch(r"/sched/intakes/([^/]+)", path)
        if m and method == "GET":
            intake = s.store.get_intake(m[1])
            if intake is None:
                raise NotFound(f"unknown intake {m[1]}")
            return 200, asdict(intake)
        if m and method == "DELETE":
            if s.store.get_intake(m[1]) is None:
                raise NotFound(f"unknown intake {m[1]}")
            if not s.store.delete_intake(m[1]):
                raise Conflict("this requirement already has tasks; reject or cancel them instead")
            return 200, {"deleted": m[1]}
        m = re.fullmatch(r"/sched/intakes/([^/]+)/analyze", path)
        if m and method == "POST":
            who = self.user(user_header)
            mode = body.get("mode")
            if (mode == "agent" or (mode == "plan" and (body.get("agent") or body.get("cwd")))) and not self.command_executors:
                raise Forbidden("this scheduler does not run programs on its machine")
            project = body.get("workspace")
            if project is not None and not isinstance(project, str):
                raise BadRequest("workspace must be a project key")
            answers = body.get("answers")
            if answers is not None and not isinstance(answers, str):
                raise BadRequest("answers must be text")
            state = s.analyze_intake(
                m[1],
                mode=str(mode),
                by=who,
                answers=answers or "",
                agent=body.get("agent") if isinstance(body.get("agent"), str) else None,
                cwd=body.get("cwd") if isinstance(body.get("cwd"), str) else None,
                workspace=project,
            )
            return 202 if state.get("status") == "running" else 200, state

        m = re.fullmatch(r"/sched/intakes/([^/]+)/split", path)
        if m and method == "POST":
            ctx = body.get("context")
            res = s.split_intake(m[1], [str(c) for c in ctx] if isinstance(ctx, list) else None)
            return 200, {
                "needs_split": res.plan.needs_split,
                "degraded": res.plan.degraded,
                "reason": res.plan.reason,
                "tasks": [_task_view(s, t) for t in res.tasks],
            }

        if route == "GET /sched/tasks":
            items = s.store.list_tasks(status=q("status"), parent=q("parent"), intake_id=q("intake"))
            return 200, {"items": [_task_view(s, t) for t in items]}
        m = re.fullmatch(r"/sched/tasks/([^/]+)", path)
        if m and method == "GET":
            task = s.store.get_task(m[1])
            if task is None:
                raise NotFound(f"unknown task {m[1]}")
            return 200, _task_view(s, task)

        m = re.fullmatch(r"/sched/tasks/([^/]+)/(confirm|reject|reassign|cancel|claim|complete)", path)
        if m and method == "POST":
            task_id, action = m[1], m[2]
            who = self.user(user_header)
            if action == "confirm":
                ws = body.get("workspace")
                if ws is not None and not isinstance(ws, dict):
                    raise BadRequest("workspace must be an object")
                task = s.confirm(
                    task_id, confirmed_by=who, assignee=_str(body, "assignee"), reason=body.get("reason") or "", workspace=ws
                )
            elif action == "reassign":
                task = s.reassign(task_id, by=who, assignee=_str(body, "assignee"), reason=body.get("reason") or "")
            elif action == "reject":
                task = s.reject(task_id, by=who, reason=_str(body, "reason"))
            elif action == "cancel":
                task = s.cancel(task_id, by=who, reason=_str(body, "reason"))
            elif action == "claim":
                task = s.claim(task_id, user_id=who)
            else:
                task = s.complete(task_id, user_id=who, result=body.get("result") or "")
            return 200, _task_view(s, task)

        m = re.fullmatch(r"/sched/tasks/([^/]+)/plan", path)
        if m and method == "POST":
            # `memory` is the chain its assignee reads through, `run` is who does it. A key that is
            # present is set (null clears it); a key that is absent is left alone.
            who = self.user(user_header)
            if not any(k in body for k in ("memory", "run", "workspace")):
                raise BadRequest("send memory, run, workspace, or any of them")
            for key in ("memory", "run", "workspace"):
                if key in body and body[key] is not None and not isinstance(body[key], dict):
                    raise BadRequest(f"{key} must be an object, or null for the default")
            task = s._task(m[1])
            if "memory" in body:
                task = s.set_memory_plan(m[1], user_id=who, plan=body["memory"])
            if "run" in body:
                if isinstance(body["run"], dict) and body["run"].get("auto") is True and not self.command_executors:
                    raise Forbidden("automatic execution requires the trusted local profile")
                task = s.set_run_plan(m[1], user_id=who, plan=body["run"])
            if "workspace" in body:
                task = s.set_workspace(m[1], user_id=who, workspace=body["workspace"])
            return 200, _task_view(s, task)

        if route == "POST /sched/collections":
            ws = body.get("workspace")
            if ws is not None and not isinstance(ws, dict):
                raise BadRequest("workspace must be an object")
            return 201, _task_view(s, s.create_collection(_str(body, "title"), by=self.user(user_header), workspace=ws))
        m = re.fullmatch(r"/sched/tasks/([^/]+)/children", path)
        if m and method == "POST":
            deps = body.get("depends_on")
            if deps is not None and not (isinstance(deps, list) and all(isinstance(d, str) for d in deps)):
                raise BadRequest("depends_on must be a list of task ids")
            ws = body.get("workspace")
            if ws is not None and not isinstance(ws, dict):
                raise BadRequest("workspace must be an object")
            child = s.add_child(
                m[1],
                by=self.user(user_header),
                title=_str(body, "title"),
                description=body.get("description") or "",
                depends_on=deps,
                workspace=ws,
                assignee=body.get("assignee") or None,
            )
            return 201, _task_view(s, child)
        m = re.fullmatch(r"/sched/tasks/([^/]+)/depends", path)
        if m and method == "POST":
            deps = body.get("depends_on")
            if not (isinstance(deps, list) and all(isinstance(d, str) for d in deps)):
                raise BadRequest("depends_on must be a list of task ids")
            return 200, _task_view(s, s.set_depends_on(m[1], by=self.user(user_header), depends_on=deps))
        m = re.fullmatch(r"/sched/tasks/([^/]+)/collection", path)
        if m and method == "POST":
            if not isinstance(body.get("open"), bool):
                raise BadRequest("open must be true or false")
            return 200, _task_view(s, s.set_collection_open(m[1], by=self.user(user_header), open=body["open"]))

        m = re.fullmatch(r"/sched/tasks/([^/]+)/pull", path)
        if m and method == "POST":
            budget = body.get("token_budget")
            if budget is not None and (not isinstance(budget, int) or budget < 1):
                raise BadRequest("token_budget must be a positive integer")
            return 200, asdict(s.pull(m[1], user_id=self.user(user_header), token_budget=budget))

        if route == "GET /sched/todos":
            who = q("user") or self.user(user_header)
            rows = []
            for a in s.store.todos(who):
                task = s.store.get_task(a.task_id)
                rows.append(
                    {
                        "assignment": asdict(a),
                        "task": _task_view(s, task) if task else None,
                        "parent": _parent_view(s, task) if task else None,
                        "last_attempt": _last_attempt(s, task, who) if task else None,
                    }
                )
            return 200, {"user": who, "items": rows}

        if route == "GET /sched/members":
            return 200, {"items": [asdict(x) for x in s.store.list_members()]}
        if route == "POST /sched/members":
            roles = body.get("roles")
            member = s.add_member(
                _str(body, "user_id"),
                _str(body, "agent_id"),
                body.get("display_name") or "",
                [str(r) for r in roles] if isinstance(roles, list) else [],
            )
            return 201, asdict(member)
        m = re.fullmatch(r"/sched/members/([^/]+)", path)
        if m and method == "DELETE":
            if not s.store.delete_member(m[1]):
                raise NotFound(f"unknown member {m[1]}")
            return 200, {"deleted": m[1]}

        if route == "GET /sched/grants":
            return 200, {"items": [asdict(g) for g in s.store.list_grants(owner=q("owner"), status=q("status") or "open")]}
        m = re.fullmatch(r"/sched/grants/([^/]+)/(granted|dismissed)", path)
        if m and method == "POST":
            if not s.store.set_grant_status(m[1], m[2]):
                raise NotFound(f"unknown grant {m[1]}")
            return 200, {"id": m[1], "status": m[2]}
        if route == "GET /sched/sources":
            return 200, {"items": self.sources.names()}
        if route == "GET /sched/local":
            if not self.command_executors:
                # A shared server must not tell callers which tools or folders its own machine has.
                return 200, {"agents": [], "workspaces": [], "running": [], "checked_at": 0, "can_run": False, "can_open_terminal": False}
            info = self.detector.detect(refresh=q("refresh") == "1")
            return 200, {
                "agents": [asdict(a) for a in info.agents],
                "workspaces": [asdict(w) for w in info.workspaces],
                "running": [asdict(r) for r in info.running],
                "can_open_terminal": terminal_supported(),
                "checked_at": info.checked_at,
                # False where the scheduler is not allowed to start programs (the cloud profile).
                "can_run": self.command_executors,
            }
        if route == "GET /sched/executors":
            mine = s.store.list_executors(owner=self.user(user_header))
            return 200, {"items": [public_view(e) for e in mine if not e.spec.get("auto")]}
        if route == "POST /sched/executors":
            who = self.user(user_header)
            problem = validate_name(body.get("name")) or validate_spec(str(body.get("kind")), body.get("spec"))
            if problem:
                raise BadRequest(problem)
            if body["name"].strip().startswith("auto:") or (isinstance(body["spec"], dict) and "auto" in body["spec"]):
                raise BadRequest("that name and the auto field are reserved for one-off runs")
            if body["kind"] in ("command", "agent") and not self.command_executors:
                raise Forbidden("this scheduler does not run programs on its machine")
            mine = s.store.list_executors(owner=who)
            if len(mine) >= MAX_EXECUTORS_PER_OWNER and not any(e.name == body["name"].strip() for e in mine):
                raise BadRequest(f"at most {MAX_EXECUTORS_PER_OWNER} executors per person")
            saved = s.store.save_executor(Executor(owner_user_id=who, name=body["name"].strip(), kind=body["kind"], spec=body["spec"]))
            return 201, public_view(saved)
        m = re.fullmatch(r"/sched/executors/([^/]+)", path)
        if m and method == "DELETE":
            found = s.store.get_executor(m[1])
            if found is None or found.owner_user_id != self.user(user_header):
                raise NotFound(f"unknown executor {m[1]}")
            s.store.delete_executor(m[1])
            return 200, {"deleted": m[1]}

        m = re.fullmatch(r"/sched/tasks/([^/]+)/dispatch", path)
        if m and method == "POST":
            who = self.user(user_header)
            if ("executor_id" in body) == ("local" in body):
                raise BadRequest("send either executor_id or local, not both and not neither")
            if "local" in body:
                if not self.command_executors:
                    raise Forbidden("this scheduler does not run programs on its machine")
                problem = run_choice_error(body["local"], self.detector)
                if problem:
                    raise BadRequest(problem)
                executor_id = executor_for_choice(s.store, who, body["local"]).id
            else:
                executor_id = _str(body, "executor_id")
            return 201, _attempt_view(s, self.dispatcher.dispatch(m[1], executor_id, by=who))
        m = re.fullmatch(r"/sched/tasks/([^/]+)/dispatches", path)
        if m and method == "GET":
            who = self.user(user_header)
            return 200, {"items": [_attempt_view(s, d) for d in s.store.list_dispatches(task_id=m[1]) if d.owner_user_id == who]}
        m = re.fullmatch(r"/sched/dispatches/([^/]+)/stop", path)
        if m and method == "POST":
            return 200, _attempt_view(s, self.dispatcher.stop(m[1], by=self.user(user_header)))
        m = re.fullmatch(r"/sched/dispatches/([^/]+)/pull", path)
        if m and method == "POST":
            budget = body.get("token_budget")
            if budget is not None and (not isinstance(budget, int) or isinstance(budget, bool) or budget < 1):
                raise BadRequest("token_budget must be a positive integer")
            return 200, asdict(self.dispatcher.pull(m[1], _str(body, "token"), budget))
        if route == "POST /sched/executors/callback":
            problem = validate_callback(body)
            if problem:
                raise BadRequest(problem)
            return 200, self.dispatcher.report(body)

        raise NotFound(f"no route {route}")


def _as(obj: Any) -> Any:
    return asdict(obj) if obj is not None else None


def _str(body: dict[str, Any], key: str) -> str:
    val = body.get(key)
    if not isinstance(val, str) or not val.strip():
        raise BadRequest(f"{key} is required")
    return val


def make_server(
    api: Api,
    host: str = "127.0.0.1",
    port: int = DEFAULT_PORT,
    token: str | None = None,
    allowed_origins: tuple[str, ...] = (),
) -> ThreadingHTTPServer:
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("the scheduler binds loopback only")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_: Any) -> None:  # keep the terminal quiet
            return

        def _send(self, status: int, payload: Any) -> None:
            data = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(data)))
            origin = self.headers.get("origin")
            if origin and origin in allowed_origins:
                self.send_header("access-control-allow-origin", origin)
                self.send_header("vary", "origin")
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:  # noqa: N802
            origin = self.headers.get("origin")
            if origin and origin not in allowed_origins:
                return self._send(403, {"error": "origin not allowed"})
            self.send_response(204)
            if origin:
                self.send_header("access-control-allow-origin", origin)
                self.send_header("access-control-allow-methods", "GET, POST, DELETE, OPTIONS")
                self.send_header(
                    "access-control-allow-headers", "content-type, authorization, x-so-sched-user"
                )
            self.end_headers()

        def _serve(self) -> None:
            url = urlparse(self.path)
            if url.path in ("/healthz", "/sched/healthz"):
                return self._send(200, {"ok": True})
            if not host_allowed(self.headers.get("host")):
                return self._send(403, {"error": "host not allowed"})
            origin = self.headers.get("origin")
            if origin and origin not in allowed_origins:
                return self._send(403, {"error": "origin not allowed"})
            if token and not uses_dispatch_token(self.command, url.path):
                got = (self.headers.get("authorization") or "").removeprefix("Bearer ").strip()
                if not hmac.compare_digest(got, token):
                    return self._send(401, {"error": "unauthorized"})
            try:
                body: dict[str, Any] = {}
                length = int(self.headers.get("content-length") or 0)
                if length > MAX_BODY:
                    raise BadRequest("body too large")
                if length:
                    parsed = json.loads(self.rfile.read(length))
                    if not isinstance(parsed, dict):
                        raise BadRequest("body must be a JSON object")
                    body = parsed
                status, payload = api.handle(
                    self.command, url.path, parse_qs(url.query), body, self.headers.get("x-so-sched-user")
                )
            except NotFound as e:
                status, payload = 404, {"error": str(e)}
            except Forbidden as e:
                status, payload = 403, {"error": str(e)}
            except MemoryUnavailable as e:
                status, payload = 503, {"error": str(e)}
            except (Conflict, IllegalTransition) as e:
                status, payload = 409, {"error": str(e)}
            except (BadRequest, ValueError) as e:
                status, payload = 400, {"error": str(e)}
            except Exception:  # noqa: BLE001 - never leak internals to the caller
                status, payload = 500, {"error": "internal error"}
            self._send(status, payload)

        do_GET = do_POST = do_DELETE = _serve  # noqa: N815

    return ThreadingHTTPServer((host, port), Handler)
