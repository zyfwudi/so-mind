from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
from typing import Callable

from .agents import InteractiveLaunch

OPEN_TIMEOUT_S = 15
# If nothing ever starts the script, the private folder still goes away.
LEFTOVER_S = 600

Opener = Callable[[str], None]


class TerminalUnavailable(RuntimeError):
    """A terminal window could not be opened here."""


def terminal_supported() -> bool:
    return sys.platform == "darwin" and shutil.which("open") is not None


def _default_opener(script: str) -> None:
    try:
        out = subprocess.run(  # noqa: S603 - fixed argv, the path is one we just created
            ["open", script], capture_output=True, timeout=OPEN_TIMEOUT_S, stdin=subprocess.DEVNULL
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise TerminalUnavailable("could not open a terminal window") from exc
    if out.returncode != 0:
        raise TerminalUnavailable("could not open a terminal window")


def _script(folder: str, prompt_file: str, script_file: str, launch: InteractiveLaunch) -> str:
    """The shell script a terminal window runs.

    Every value in it is a path or a flag we chose, each passed through shlex.quote. The task text is
    not in the script: it is read from a private file, which is deleted before the agent starts, and
    handed over as one quoted argument, so nothing in it can be taken for shell syntax.
    """
    q = shlex.quote
    return "\n".join(
        [
            "#!/bin/bash",
            "# Written by so-sched for one hand-off. It removes itself and the task file, then starts the agent.",
            f"prompt=$(cat {q(prompt_file)})",
            f"rm -f {q(prompt_file)} {q(script_file)}",
            f"rmdir {q(folder)} 2>/dev/null",
            f"cd {q(launch.cwd)} || {{ echo 'The folder is gone: '{q(launch.cwd)}; exec \"$SHELL\"; }}",
            "exec " + " ".join(q(a) for a in launch.argv) + ' "$prompt"',
            "",
        ]
    )


def open_session(launch: InteractiveLaunch, *, opener: Opener | None = None, supported: bool | None = None) -> None:
    """Open a terminal window running the agent with the task already typed in as its first message."""
    if not (terminal_supported() if supported is None else supported):
        raise TerminalUnavailable("opening a terminal window is only supported on macOS for now")
    folder = tempfile.mkdtemp(prefix="so-sched-handoff-")  # mode 0700: only this user can look inside
    prompt_file = os.path.join(folder, "task.txt")
    script_file = os.path.join(folder, "start.command")
    try:
        fd = os.open(prompt_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(launch.prompt)
        fd = os.open(script_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(_script(folder, prompt_file, script_file, launch))
        (opener or _default_opener)(script_file)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    timer = threading.Timer(LEFTOVER_S, shutil.rmtree, args=(folder,), kwargs={"ignore_errors": True})
    timer.daemon = True
    timer.start()
