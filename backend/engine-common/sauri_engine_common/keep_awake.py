"""Prevent idle sleep only while a native engine is working."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from types import TracebackType


class KeepAwakeError(RuntimeError):
    """The operating system could not start the idle-sleep inhibitor."""


def inhibitor_command(pid: int) -> list[str] | None:
    """The command that keeps the machine awake while ``pid`` lives; None where the system offers none."""
    if sys.platform == "darwin":
        return ["caffeinate", "-i", "-w", str(pid)]
    if sys.platform.startswith("linux"):
        inhibit = shutil.which("systemd-inhibit")
        tail = shutil.which("tail")
        # A systemd-logind block lock held by a command that ends with the engine (Requirement 8.6).
        if inhibit and tail:
            return [inhibit, "--what=sleep:idle", "--who=Sauri", "--why=Processing a meeting", "--mode=block",
                    tail, f"--pid={pid}", "-f", "/dev/null"]
    return None


class KeepAwake:
    def __init__(self) -> None:
        self.process: subprocess.Popen[bytes] | None = None

    def __enter__(self) -> KeepAwake:
        command = inhibitor_command(os.getpid())
        if command is not None:
            try:
                self.process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except OSError as exc:
                raise KeepAwakeError("keep_awake_failed") from exc
        return self

    def __exit__(
        self, exc_type: type[BaseException] | None,
        exc: BaseException | None, traceback: TracebackType | None,
    ) -> None:
        if self.process is not None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
