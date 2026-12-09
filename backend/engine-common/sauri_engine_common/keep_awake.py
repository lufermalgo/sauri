"""Prevent idle sleep only while a native engine is working.

macOS: ``caffeinate -i`` bound to this process. Linux: a systemd-logind block lock (``systemd-inhibit``). Windows:
``SetThreadExecutionState`` held by a small thread of its own, since the request lasts only as long as the thread
that made it (Requirement 8.6).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
from types import TracebackType

if sys.platform == "win32":
    import ctypes

    _ES_CONTINUOUS = 0x80000000
    _ES_SYSTEM_REQUIRED = 0x00000001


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
        self._release: threading.Event | None = None
        self._holder: threading.Thread | None = None

    def __enter__(self) -> KeepAwake:
        command = inhibitor_command(os.getpid())
        if command is not None:
            try:
                self.process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except OSError as exc:
                raise KeepAwakeError("keep_awake_failed") from exc
        elif sys.platform == "win32":
            self._hold_windows()
        return self

    if sys.platform == "win32":

        def _hold_windows(self) -> None:
            release, started = threading.Event(), threading.Event()
            granted: list[bool] = []

            def hold() -> None:
                kernel32 = ctypes.windll.kernel32
                granted.append(bool(kernel32.SetThreadExecutionState(_ES_CONTINUOUS | _ES_SYSTEM_REQUIRED)))
                started.set()
                release.wait()
                kernel32.SetThreadExecutionState(_ES_CONTINUOUS)

            holder = threading.Thread(target=hold, name="keep-awake", daemon=True)
            holder.start()
            started.wait(5)
            if not granted or not granted[0]:
                release.set()
                raise KeepAwakeError("keep_awake_failed")
            self._release, self._holder = release, holder

    else:

        def _hold_windows(self) -> None:
            return None

    def __exit__(
        self, exc_type: type[BaseException] | None,
        exc: BaseException | None, traceback: TracebackType | None,
    ) -> None:
        if self._release is not None and self._holder is not None:
            self._release.set()
            self._holder.join(timeout=5)
            self._release = self._holder = None
        if self.process is not None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
