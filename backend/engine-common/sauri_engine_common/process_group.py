"""Run an engine's helper program (whisper-cli, the VAD tool) so that nothing outlives its job (#1166).

``run`` mirrors the parts of ``subprocess.run`` the engines use, but starts the child in its own
process group (a Job Object on Windows, ``portable.ProcessTree``), polls while it waits, and kills the
whole group when the job is cancelled (the caller left), when the time runs out, or when the engine shuts
down (``kill_all``). A child that kept running after its parent stopped used to go on through the rest of a
recording nobody was waiting for.
"""

from __future__ import annotations

import subprocess
import threading
import time
from collections.abc import Mapping, Sequence
from contextlib import suppress
from typing import Any

from sauri_engine_common import cancellation
from sauri_engine_common.portable import ProcessTree, child_group_kwargs

POLL_S = 0.5

_live: dict[int, tuple[subprocess.Popen[Any], ProcessTree]] = {}
_lock = threading.Lock()


def _kill(process: subprocess.Popen[Any], tree: ProcessTree) -> None:
    with suppress(ProcessLookupError, PermissionError):
        tree.kill()
    with suppress(Exception):
        process.communicate(timeout=5)  # reaps the child and drains its pipes


def kill_all() -> None:
    """Kill every helper still running (engine shutdown)."""
    with _lock:
        trees = [tree for _, tree in _live.values()]
    for tree in trees:
        with suppress(ProcessLookupError, PermissionError):
            tree.kill()


def run(
    command: Sequence[str],
    *,
    timeout: float,
    check: bool = True,
    capture_output: bool = True,
    text: bool = False,
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
) -> subprocess.CompletedProcess[Any]:
    """Like ``subprocess.run`` (same arguments, plus ``env`` and ``cwd``) but the child is killed on cancellation or
    timeout."""
    pipe = subprocess.PIPE if capture_output else None
    process = subprocess.Popen(command, stdout=pipe, stderr=pipe, text=text, env=env, cwd=cwd, **child_group_kwargs())
    tree = ProcessTree(process.pid)
    with _lock:
        _live[process.pid] = (process, tree)
    deadline = time.monotonic() + timeout
    try:
        while True:
            try:
                stdout, stderr = process.communicate(timeout=max(min(POLL_S, deadline - time.monotonic()), 0.01))
                break
            except subprocess.TimeoutExpired:
                if cancellation.cancelled():
                    raise cancellation.JobCancelled from None
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(command, timeout) from None
    except BaseException:
        _kill(process, tree)
        raise
    finally:
        with _lock:
            _live.pop(process.pid, None)
        tree.close()
    if check and process.returncode:
        raise subprocess.CalledProcessError(process.returncode, command, stdout, stderr)
    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
