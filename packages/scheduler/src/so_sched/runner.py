from __future__ import annotations

import json
import os
import signal
import subprocess
import tempfile
import threading
import urllib.error
import urllib.request
from typing import Callable

from .agents import build_interactive, build_launch
from .analyzer import ANALYSIS_TIMEOUT_S, AnalysisError
from .dispatch import Dispatcher
from .executors import BASE_ENV, DEFAULT_TIMEOUT_S, validate_spec
from .models import Dispatch, Executor, Task
from .pull import MemoryPack
from .terminal import TerminalUnavailable, open_session

# Tells the so-mind hooks inside a spawned agent not to capture or inject: the memory it
# needs was already pulled, and its own work must not feed back as if the owner typed it.
SDK_CHILD_ENV = "SO_MIND_SDK_CHILD"
TAIL_CHARS = 2000
AGENT_TAIL_CHARS = 3500
MAX_REPLY_CHARS = 100_000
HTTP_TIMEOUT_S = 10
REAP_INTERVAL_S = 30
NO_MEMORY_NOTE = "No memory could be read for this task. Work from the task text alone and say so in your report."

ExitHook = Callable[..., None]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):  # noqa: ANN002, ANN003
        return None


class Runner:
    """Starts a registered executor: a local command, a service on this machine, or a local agent.

    Task text goes in on stdin / the POST body, never into argv, so it cannot become shell syntax.
    A command or service reads memory itself through its dispatch token. A local agent gets no token at
    all: the runner pulls the memory for it and settles the attempt from how the process ends.
    """

    def __init__(self, callback_url: str) -> None:
        self.callback_url = callback_url.rstrip("/")
        self.on_exit: ExitHook | None = None
        self.dispatcher: Dispatcher | None = None
        self.handoff = open_session  # replaced in tests, so no window is ever opened by one
        self._procs: dict[str, subprocess.Popen] = {}
        self._cancelled: set[str] = set()
        self._lock = threading.Lock()

    def attach(self, dispatcher: Dispatcher) -> None:
        self.dispatcher = dispatcher
        self.on_exit = dispatcher.exited

    # Launcher ----------------------------------------------------------------

    def launch(self, dispatch: Dispatch, executor: Executor, task: Task, token: str) -> None:
        problem = validate_spec(executor.kind, executor.spec)
        if problem:
            raise ValueError(problem)
        if executor.kind == "agent":
            target = self._hand_off if executor.spec.get("interactive") else self._start_agent
            threading.Thread(target=target, args=(dispatch, executor, task), daemon=True).start()
            return
        payload = json.dumps(
            {
                "dispatch_id": dispatch.id,
                "task_id": task.id,
                "token": token,
                "callback_url": self.callback_url,
                "attempt": dispatch.attempt,
                "task": {"title": task.title, "description": task.description},
            }
        )
        if executor.kind == "command":
            env = self._env(executor)
            env.update(
                SO_SCHED_DISPATCH_ID=dispatch.id,
                SO_SCHED_TASK_ID=dispatch.task_id,
                SO_SCHED_DISPATCH_TOKEN=token,
                SO_SCHED_CALLBACK_URL=self.callback_url,
            )
            self._spawn(dispatch.id, executor.spec["argv"], executor.spec.get("cwd"), env, payload, executor)
        else:
            threading.Thread(
                target=self._post, args=(dispatch.id, executor.spec["url"], payload), daemon=True
            ).start()

    def run_analysis(self, agent: str, cwd: str, prompt: str) -> str:
        """Run a read-only agent once on a prompt and return its final reply. Blocks until it ends.

        Nothing is dispatched or saved: no task exists yet, so there is no attempt to record. The mode is
        fixed to read, and the caller has already checked the folder with the same rules as a task.
        """
        spec = {"agent": agent, "cwd": cwd, "mode": "read", "auto": True}
        executor = Executor(owner_user_id="", name="analysis", kind="agent", spec=spec)
        launch = build_launch(executor, None, None, prompt=prompt)
        env = self._env(executor)
        env[SDK_CHILD_ENV] = "1"
        env["SO_MEMORY_SDK_CHILD"] = "1"
        try:
            proc = subprocess.Popen(  # noqa: S603 - argv is a list, no shell
                launch.argv,
                cwd=launch.cwd,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=os.name == "posix",
            )
            try:
                out, _ = proc.communicate(launch.stdin.encode(), timeout=ANALYSIS_TIMEOUT_S)
            except subprocess.TimeoutExpired:
                _kill(proc)  # the whole group, so nothing the agent started keeps running
                proc.wait()
                raise AnalysisError(f"the agent did not finish within {ANALYSIS_TIMEOUT_S}s") from None
            if proc.returncode != 0:
                raise AnalysisError(f"the agent exited with code {proc.returncode}")
            reply = _read(launch.reply_file, MAX_REPLY_CHARS) if launch.reply_file else ""
            return reply or out.decode("utf-8", "replace")[-MAX_REPLY_CHARS:]
        except OSError:
            raise AnalysisError("the agent could not be started") from None
        finally:
            _discard(launch.reply_file)

    def stop(self, dispatch_id: str) -> None:
        with self._lock:
            self._cancelled.add(dispatch_id)
            proc = self._procs.get(dispatch_id)
        if proc is not None:
            _kill(proc)

    # processes ---------------------------------------------------------------

    @staticmethod
    def _env(executor: Executor) -> dict[str, str]:
        env = {k: os.environ[k] for k in BASE_ENV if k in os.environ}
        env.update({k: os.environ[k] for k in executor.spec.get("env", []) if k in os.environ})
        return env

    def _spawn(
        self,
        dispatch_id: str,
        argv: list[str],
        cwd: str | None,
        env: dict[str, str],
        stdin_text: str,
        executor: Executor,
        reply_file: str | None = None,
    ) -> None:
        out, err = tempfile.TemporaryFile(), tempfile.TemporaryFile()
        try:
            proc = subprocess.Popen(  # noqa: S603 - argv is a list, no shell
                argv,
                cwd=cwd,
                env=env,
                stdin=subprocess.PIPE,
                stdout=out,
                stderr=err,
                start_new_session=os.name == "posix",
            )
        except OSError:
            out.close()
            err.close()
            _discard(reply_file)
            raise
        with self._lock:
            self._procs[dispatch_id] = proc
        timeout = executor.spec.get("timeout_s") or DEFAULT_TIMEOUT_S
        tail = AGENT_TAIL_CHARS if executor.kind == "agent" else TAIL_CHARS
        threading.Thread(
            target=self._watch, args=(dispatch_id, proc, stdin_text, timeout, out, err, reply_file, tail), daemon=True
        ).start()

    def _watch(self, dispatch_id, proc, stdin_text, timeout, out, err, reply_file, tail) -> None:  # noqa: ANN001
        try:
            try:
                proc.communicate(stdin_text.encode(), timeout=timeout)
            except subprocess.TimeoutExpired:
                _kill(proc)
                proc.wait()
                return self._exited(dispatch_id, ok=False, detail=f"timed out after {timeout}s")
            except OSError:
                pass  # the child closed stdin early; its exit code still tells the story
            proc.wait()
            if proc.returncode == 0:
                reply = _read(reply_file, tail) if reply_file else ""
                self._exited(dispatch_id, ok=True, detail=reply or _tail(out, tail))
            else:
                self._exited(dispatch_id, ok=False, detail=f"exit code {proc.returncode}: {_tail(err, 300)}")
        finally:
            with self._lock:
                self._procs.pop(dispatch_id, None)
                self._cancelled.discard(dispatch_id)
            out.close()
            err.close()
            _discard(reply_file)

    # local agents ------------------------------------------------------------

    def _start_agent(self, dispatch: Dispatch, executor: Executor, task: Task) -> None:
        """Runs off the dispatching thread: pulling memory is a network call."""
        reply_file = None
        try:
            pack, note = self._pull(dispatch, task)
            launch = build_launch(executor, task, pack, memory_note=note)
            reply_file = launch.reply_file
            with self._lock:
                if dispatch.id in self._cancelled:
                    self._cancelled.discard(dispatch.id)
                    _discard(reply_file)
                    return  # stopped before it began; the dispatcher already settled it
            env = self._env(executor)
            env[SDK_CHILD_ENV] = "1"
            env["SO_MEMORY_SDK_CHILD"] = "1"
            self._spawn(dispatch.id, launch.argv, launch.cwd, env, launch.stdin, executor, reply_file)
        except FileNotFoundError as exc:
            _discard(reply_file)
            self._exited(dispatch.id, ok=False, detail=str(exc))
        except Exception:  # noqa: BLE001 - never leave the attempt hanging until its lease runs out
            _discard(reply_file)
            self._exited(dispatch.id, ok=False, detail="could not start the agent")

    def _hand_off(self, dispatch: Dispatch, executor: Executor, task: Task) -> None:
        """Open a window with the task typed in. After that the person is in charge, not this process."""
        reply = None
        try:
            pack, note = self._pull(dispatch, task)
            self.handoff(build_interactive(executor, task, pack, memory_note=note))
            reply = (True, "Opened in a terminal window. Finish it there, then mark the task done here.")
        except FileNotFoundError as exc:
            reply = (False, str(exc))
        except TerminalUnavailable as exc:
            reply = (False, str(exc))
        except Exception:  # noqa: BLE001 - never leave the attempt hanging until its lease runs out
            reply = (False, "could not open the terminal window")
        ok, detail = reply
        if self.dispatcher is not None:
            self.dispatcher.handed_off(dispatch.id, ok=ok, detail=detail)

    def _pull(self, dispatch: Dispatch, task: Task) -> tuple[MemoryPack | None, str]:
        if self.dispatcher is None:
            return None, NO_MEMORY_NOTE
        try:
            pack = self.dispatcher.s.pull(task.id, user_id=dispatch.owner_user_id)
        except Exception:  # noqa: BLE001
            # A graph-authorized automatic execution must not silently lose its context chain.
            plan = task.metadata.get("run_plan")
            if isinstance(plan, dict) and plan.get("auto") is True:
                raise RuntimeError("automatic run could not read its context chain") from None
            return None, NO_MEMORY_NOTE
        return pack, ""

    # http --------------------------------------------------------------------

    def _post(self, dispatch_id: str, url: str, payload: str) -> None:
        req = urllib.request.Request(
            url, data=payload.encode(), method="POST", headers={"content-type": "application/json"}
        )
        try:
            with urllib.request.build_opener(_NoRedirect).open(req, timeout=HTTP_TIMEOUT_S):
                pass  # accepted; the executor reports through the callback and the lease covers silence
        except urllib.error.HTTPError as e:
            self._exited(dispatch_id, ok=False, detail=f"executor refused the task (HTTP {e.code})")
        except (urllib.error.URLError, OSError):
            self._exited(dispatch_id, ok=False, detail="executor is not reachable")

    def _exited(self, dispatch_id: str, *, ok: bool, detail: str) -> None:
        if self.on_exit is not None:
            self.on_exit(dispatch_id, ok=ok, detail=detail)


def _kill(proc: subprocess.Popen) -> None:
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except (ProcessLookupError, PermissionError):
        pass


def _tail(f, limit: int = TAIL_CHARS) -> str:  # noqa: ANN001
    try:
        size = f.seek(0, os.SEEK_END)
        f.seek(max(0, size - limit))
        return f.read().decode("utf-8", "replace").strip()
    except (OSError, ValueError):
        return ""


def _read(path: str | None, limit: int) -> str:
    if not path:
        return ""
    try:
        with open(path, "rb") as f:
            return _tail(f, limit)
    except OSError:
        return ""


def _discard(path: str | None) -> None:
    if path:
        try:
            os.unlink(path)
        except OSError:
            pass


def start_reaper(dispatcher: Dispatcher, interval_s: int = REAP_INTERVAL_S) -> threading.Event:
    """Sweep expired leases in the background. Set the returned event to stop it."""
    stop = threading.Event()

    def loop() -> None:
        while not stop.wait(interval_s):
            try:
                dispatcher.reap()
            except Exception:  # noqa: BLE001 - one bad sweep must not end the loop
                pass

    threading.Thread(target=loop, daemon=True).start()
    return stop
