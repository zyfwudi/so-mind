from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import asdict
from typing import Any

from .api import DEFAULT_PORT, Api, make_server
from .dispatch import Dispatcher, dispatch_view
from .flow import FlowRuntime, start_flow
from .executors import validate_name, validate_spec, public_view
from .models import Executor
from .profile import default_origins, profile_from_env
from .llm import llm_from_env
from .memory_client import MemoryUnavailable, memory_from_env
from .runner import Runner, start_reaper
from .service import Scheduler
from .store import Store, default_db_path


def _user(args: argparse.Namespace) -> str:
    who = args.user or os.environ.get("SO_SCHED_USER", "")
    if not who:
        sys.exit("no user: pass --user or set SO_SCHED_USER")
    return who


def _print(data: Any) -> None:
    print(json.dumps(data, ensure_ascii=False, indent=2))


def _call_api(args: argparse.Namespace, who: str, path: str, payload: dict[str, Any]) -> None:
    """Dispatch and agent analysis run inside the serving process, which owns the child processes."""
    import urllib.error
    import urllib.request

    base = (args.api or f"http://127.0.0.1:{os.environ.get('SO_SCHED_PORT', DEFAULT_PORT)}").rstrip("/")
    headers = {"content-type": "application/json", "x-so-sched-user": who}
    if os.environ.get("SO_SCHED_TOKEN"):
        headers["authorization"] = f"Bearer {os.environ['SO_SCHED_TOKEN']}"
    req = urllib.request.Request(f"{base}{path}", data=json.dumps(payload).encode(), method="POST", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            _print(json.load(res))
    except urllib.error.HTTPError as e:
        sys.exit(f"{e.code}: {json.load(e).get('error', 'failed')}")
    except urllib.error.URLError:
        sys.exit("the scheduler is not running; start it with `so-sched serve`")


def _dispatch_via_api(args: argparse.Namespace, who: str) -> None:
    local = {"agent": args.agent, "cwd": os.path.abspath(args.cwd or "."), "mode": args.mode}
    if args.terminal:
        local["interactive"] = True
    _call_api(args, who, f"/sched/tasks/{args.task_id}/dispatch", {"executor_id": args.executor} if args.executor else {"local": local})


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="so-sched", description="Task intake and assignment on top of so-mind")
    p.add_argument("--db", help="scheduler database (default: ~/.so-mind/scheduler.db or $SO_SCHED_DB)")
    p.add_argument("--user", help="acting user (default: $SO_SCHED_USER)")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("intake", help="submit a requirement and split it")
    s.add_argument("content")
    s.add_argument("--source-type", default="manual")
    s.add_argument("--source-id")
    s.add_argument("--no-split", action="store_true")
    s.add_argument("--event-plan", action="store_true", help="enqueue planning for the resident event flow (no inline split)")

    s = sub.add_parser("analyze", help="analyse a requirement before splitting it (needs `serve` running)")
    s.add_argument("intake_id")
    s.add_argument("--mode", choices=["quick", "agent", "plan"], default="quick", help="quick = one LLM call; agent = a read-only coding agent reads the folder; plan = the team planner")
    s.add_argument("--agent", choices=["claude", "codex"], help="with --mode agent, or --mode plan to let it answer code questions")
    s.add_argument("--cwd", help="folder the agent reads")
    s.add_argument("--workspace", help="project key such as host/owner/repo, with --mode plan")
    s.add_argument("--answers", help="your answers to the questions of an earlier analysis")
    s.add_argument("--api", default=None, help="scheduler address (default http://127.0.0.1:$SO_SCHED_PORT)")

    sub.add_parser("tasks", help="list tasks").add_argument("--status")
    sub.add_parser("todo", help="list the acting user's todos")

    s = sub.add_parser("confirm", help="accept a proposed task and name the assignee")
    s.add_argument("task_id")
    s.add_argument("--assignee", required=True)

    s = sub.add_parser("reject", help="reject a proposed task")
    s.add_argument("task_id")
    s.add_argument("--reason", required=True)

    s = sub.add_parser("pull", help="fetch the memory pack for a task assigned to you")
    s.add_argument("task_id")
    s.add_argument("--budget", type=int)
    sub.add_parser("grants", help="memories others asked you to share (you grant them in the panel)")

    sub.add_parser("claim", help="claim a task assigned to you").add_argument("task_id")
    s = sub.add_parser("complete", help="finish a task you claimed")
    s.add_argument("task_id")
    s.add_argument("--result", default="")

    s = sub.add_parser("member", help="manage members")
    s.add_argument("action", choices=["add", "list", "remove"])
    s.add_argument("user_id", nargs="?")
    s.add_argument("--agent-id")
    s.add_argument("--name", default="")
    s.add_argument("--role", action="append", default=[])

    s = sub.add_parser("executor", help="register your own digital employees")
    s.add_argument("action", choices=["add", "list", "remove"])
    s.add_argument("name", nargs="?", help="executor name (add) or id (remove)")
    s.add_argument("--kind", choices=["command", "http", "agent"], default="command")
    s.add_argument("--agent", choices=["claude", "codex"], help="local agent (--kind agent)")
    s.add_argument("--mode", choices=["read", "edit"], help="agent may only read, or also edit files in --cwd (default read)")
    s.add_argument("--model", help="model name passed to the agent")
    s.add_argument("--url", help="http executor on this machine")
    s.add_argument("--cwd")
    s.add_argument("--timeout", type=int, dest="timeout_s")
    s.add_argument("--env", action="append", default=[], help="environment variable to pass through (repeatable)")
    s.add_argument("argv", nargs="*", help="command and arguments, after --")

    s = sub.add_parser("local", help="show the coding agents and workspaces found on this machine")
    s.add_argument("--refresh", action="store_true", help="look again instead of using the last result")

    s = sub.add_parser("dispatch", help="run one of your assigned tasks on an executor or a local agent (needs `serve` running)")
    s.add_argument("task_id")
    s.add_argument("--executor", help="executor id")
    s.add_argument("--agent", choices=["claude", "codex"], help="run on a local agent instead (with --cwd)")
    s.add_argument("--cwd", help="folder the local agent works in")
    s.add_argument("--mode", choices=["read", "edit"], default="read")
    s.add_argument("--terminal", action="store_true", help="open a terminal window with the task typed in, instead of running in the background")
    s.add_argument("--api", default=None, help="scheduler address (default http://127.0.0.1:$SO_SCHED_PORT)")

    s = sub.add_parser("events", help="inspect the local durable event log (references only)")
    s.add_argument("--limit", type=int, default=100)
    s = sub.add_parser("flow-arm", help="opt a task into one automatic execution on your registered executor")
    s.add_argument("task_id")
    s.add_argument("--executor", required=True)
    s = sub.add_parser("flow-disarm", help="remove automatic execution permission from a task")
    s.add_argument("task_id")
    s = sub.add_parser("serve", help="run the HTTP API on loopback")
    s.add_argument("--event-flow", action="store_true", help="enable the durable local planning and graph handoff loop")
    s.add_argument("--port", type=int, default=int(os.environ.get("SO_SCHED_PORT", DEFAULT_PORT)))
    s.add_argument("--origin", action="append", default=[], help="allowed browser origin (repeatable)")
    return p


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)
    store = Store(args.db or default_db_path())
    sched = Scheduler(
        store,
        llm_from_env(),
        memory_from_env(),
        auto_dispatch=os.environ.get("SO_SCHED_AUTO_DISPATCH") == "1",
        auto_threshold=float(os.environ.get("SO_SCHED_AUTO_THRESHOLD", "0.8")),
    )

    if args.cmd == "intake":
        intake, created = sched.submit(
            args.content,
            source_type=args.source_type,
            source_id=args.source_id,
            created_by=args.user or os.environ.get("SO_SCHED_USER"),
            event_plan=args.event_plan,
        )
        out: dict[str, Any] = {"intake": asdict(intake), "created": created}
        if not args.no_split and not args.event_plan:
            res = sched.split_intake(intake.id)
            out.update(reason=res.plan.reason, degraded=res.plan.degraded, tasks=[asdict(t) for t in res.tasks])
        _print(out)
    elif args.cmd == "analyze":
        if args.mode == "agent" and not (args.agent and args.cwd):
            sys.exit("--mode agent needs --agent and --cwd")
        if bool(args.agent) != bool(args.cwd):
            sys.exit("--agent and --cwd go together")
        body: dict[str, Any] = {"mode": args.mode}
        if args.answers:
            body["answers"] = args.answers
        if args.workspace:
            body["workspace"] = args.workspace
        if args.agent:
            body.update(agent=args.agent, cwd=os.path.abspath(args.cwd))
        _call_api(args, _user(args), f"/sched/intakes/{args.intake_id}/analyze", body)
    elif args.cmd == "tasks":
        _print([asdict(t) for t in store.list_tasks(status=args.status)])
    elif args.cmd == "todo":
        who = _user(args)
        _print([{"task": asdict(t), "assignment": asdict(a)} for a in store.todos(who) if (t := store.get_task(a.task_id))])
    elif args.cmd == "confirm":
        _print(asdict(sched.confirm(args.task_id, confirmed_by=_user(args), assignee=args.assignee)))
    elif args.cmd == "reject":
        _print(asdict(sched.reject(args.task_id, by=_user(args), reason=args.reason)))
    elif args.cmd == "pull":
        try:
            _print(asdict(sched.pull(args.task_id, user_id=_user(args), token_budget=args.budget)))
        except MemoryUnavailable as exc:
            sys.exit(f"memory unavailable: {exc}")
    elif args.cmd == "grants":
        _print([asdict(g) for g in store.list_grants(owner=_user(args))])
    elif args.cmd == "claim":
        _print(asdict(sched.claim(args.task_id, user_id=_user(args))))
    elif args.cmd == "complete":
        _print(asdict(sched.complete(args.task_id, user_id=_user(args), result=args.result)))
    elif args.cmd == "member":
        if args.action == "list":
            _print([asdict(m) for m in store.list_members()])
        elif args.action == "add":
            if not args.user_id or not args.agent_id:
                sys.exit("usage: so-sched member add <user_id> --agent-id <agent>")
            _print(asdict(sched.add_member(args.user_id, args.agent_id, args.name, args.role)))
        else:
            if not args.user_id:
                sys.exit("usage: so-sched member remove <user_id>")
            _print({"removed": store.delete_member(args.user_id)})
    elif args.cmd == "executor":
        who = _user(args)
        if args.action == "list":
            _print([public_view(e) for e in store.list_executors(owner=who) if not e.spec.get("auto")])
        elif args.action == "remove":
            found = store.get_executor(args.name or "")
            _print({"removed": bool(found and found.owner_user_id == who and store.delete_executor(found.id))})
        else:
            if args.kind == "http":
                spec: dict[str, Any] = {"url": args.url}
            elif args.kind == "agent":
                spec = {k: v for k, v in (("agent", args.agent), ("cwd", args.cwd), ("mode", args.mode), ("model", args.model), ("timeout_s", args.timeout_s), ("env", args.env or None)) if v}
            else:
                spec = {"argv": args.argv}
                spec.update({k: v for k, v in (("cwd", args.cwd), ("timeout_s", args.timeout_s), ("env", args.env or None)) if v})
            if (args.name or "").startswith("auto:"):
                sys.exit("names starting with auto: are reserved for one-off runs")
            problem = validate_name(args.name) or validate_spec(args.kind, spec)
            if problem:
                sys.exit(problem)
            _print(public_view(store.save_executor(Executor(owner_user_id=who, name=args.name.strip(), kind=args.kind, spec=spec))))
    elif args.cmd == "local":
        from .local import LocalDetector

        info = LocalDetector().detect(refresh=args.refresh)
        _print({"agents": [asdict(a) for a in info.agents], "workspaces": [asdict(w) for w in info.workspaces]})
    elif args.cmd == "dispatch":
        if bool(args.executor) == bool(args.agent):
            sys.exit("give either --executor, or --agent with --cwd")
        if args.agent and not args.cwd:
            sys.exit("--agent needs --cwd")
        _dispatch_via_api(args, _user(args))
    elif args.cmd == "events":
        if not 1 <= args.limit <= 1000:
            sys.exit("--limit must be 1..1000")
        _print(store.events.inspect(args.limit))
    elif args.cmd == "flow-arm":
        _print(asdict(sched.set_run_plan(args.task_id, user_id=_user(args),
                                        plan={"kind": "executor", "executor_id": args.executor, "auto": True})))
    elif args.cmd == "flow-disarm":
        from .service import RUN_PLAN_KEY
        task = sched._task(args.task_id)
        plan = task.metadata.get(RUN_PLAN_KEY)
        if isinstance(plan, dict) and plan.get("kind") == "executor":
            plan = {**plan, "auto": False}
        _print(asdict(sched.set_run_plan(task.id, user_id=_user(args), plan=plan)))
    elif args.cmd == "serve":
        try:
            profile = profile_from_env()
        except ValueError as exc:
            sys.exit(str(exc))
        event_flow = args.event_flow or os.environ.get("SO_SCHED_EVENT_FLOW") == "1"
        if event_flow and not profile.programs:
            sys.exit("event flow is currently supported only in the trusted local profile")
        token = os.environ.get("SO_SCHED_TOKEN") or None
        if profile.require_token and token is None:
            sys.exit(f"SO_SCHED_PROFILE={profile.name} needs SO_SCHED_TOKEN")
        if token is None:
            print("warning: SO_SCHED_TOKEN is not set; any process on this machine can call this API", file=sys.stderr)
        dispatcher = Dispatcher(sched)
        if profile.programs:
            runner = Runner(f"http://127.0.0.1:{args.port}/sched/executors/callback")
            dispatcher = Dispatcher(sched, runner)
            runner.attach(dispatcher)
            sched.agent_runner = runner.run_analysis
        dispatcher.reap()  # attempts that were running when the last process died are lost, not running
        stop_reaper = start_reaper(dispatcher)
        server = make_server(
            Api(
                sched,
                default_user=os.environ.get("SO_SCHED_USER"),
                dispatcher=dispatcher,
                command_executors=profile.programs,
            ),
            port=args.port,
            token=token,
            allowed_origins=tuple(dict.fromkeys([*default_origins(profile), *args.origin])),
        )
        stop_flow = start_flow(FlowRuntime(sched, dispatcher, allow_launch=True)) if event_flow else None
        print(f"so-sched listening on http://127.0.0.1:{args.port}", file=sys.stderr)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stop_reaper.set()
            if stop_flow is not None:
                stop_flow.set()
            server.server_close()


if __name__ == "__main__":
    main()
