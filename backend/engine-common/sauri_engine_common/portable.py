"""The few operating-system primitives Sauri needs that POSIX and Windows spell differently.

On macOS and Linux every function here does exactly what the code did before this module existed (``flock``,
``fchmod``, ``O_NOFOLLOW``, process groups, ``add_signal_handler``). On Windows:

- locks use ``msvcrt.locking`` on the first byte of the lock file;
- private files rely on the folder's ACL (the desktop app sets it), so there is no mode to change;
- a final link is refused with ``lstat`` before opening, and files open in binary mode;
- a child and everything it starts live in a Job Object that dies with its handle;
- there are no POSIX signals: Ctrl+C/Ctrl+Break and, when the desktop app asks for it, the end of ``stdin`` stop the
  process in order (design D2 in the Windows/Linux spec).
"""

from __future__ import annotations

import asyncio
import errno
import logging
import os
import signal
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Final, Literal

logger = logging.getLogger(__name__)

STOP_ON_STDIN_EOF_ENV: Final = "SAURI_STOP_ON_STDIN_EOF"

if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: Final = 9
    _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Final = 0x2000
    _PROCESS_SET_QUOTA: Final = 0x0100
    _PROCESS_TERMINATE: Final = 0x0001

    class _IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
        )]

    class _BasicLimits(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _BasicLimits),
            ("IoInfo", _IoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
    _kernel32.SetInformationJobObject.restype = wintypes.BOOL
    _kernel32.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    _kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _kernel32.TerminateJobObject.restype = wintypes.BOOL
    _kernel32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _kernel32.CloseHandle.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
else:
    import fcntl


# --- files ---------------------------------------------------------------------------------------------------


class FileLock:
    """An exclusive lock between processes on an open descriptor, taken without blocking."""

    def __init__(self, fd: int) -> None:
        self.fd = fd
        self.held = False

    def try_acquire(self) -> bool:
        """True when this call took the lock; False when another process holds it."""
        try:
            if sys.platform == "win32":
                os.lseek(self.fd, 0, os.SEEK_SET)
                msvcrt.locking(self.fd, msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        except PermissionError:  # msvcrt reports a held lock as EACCES
            return False
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EDEADLK):
                return False
            raise
        self.held = True
        return True

    def release(self) -> None:
        if not self.held:
            return
        self.held = False
        if sys.platform == "win32":
            os.lseek(self.fd, 0, os.SEEK_SET)
            msvcrt.locking(self.fd, msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(self.fd, fcntl.LOCK_UN)


def make_private(fd: int) -> None:
    """Owner-only file (0600). On Windows the folder's ACL, set by the desktop app, already limits it to the user."""
    if sys.platform != "win32":
        os.fchmod(fd, 0o600)


def make_private_dir(path: Path) -> None:
    """Owner-only folder (0700); on Windows its ACL comes from the desktop app."""
    if sys.platform != "win32":
        os.chmod(path, 0o700)


def is_link(path: Path | str) -> bool:
    """A symbolic link, or on Windows any reparse point (junctions included)."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False
    if stat.S_ISLNK(info.st_mode):
        return True
    attributes = getattr(info, "st_file_attributes", 0)
    return bool(attributes & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))


def open_nofollow(path: Path | str, flags: int, mode: int = 0o600) -> int:
    """``os.open`` that refuses a final link. Windows has no ``O_NOFOLLOW``: the path is checked first, and the file
    opens in binary mode so bytes are never translated."""
    if sys.platform == "win32":
        if is_link(path):
            raise OSError(errno.ELOOP, os.strerror(errno.ELOOP), str(path))
        return os.open(path, flags | os.O_BINARY, mode)
    return os.open(path, flags | os.O_NOFOLLOW, mode)


# --- processes -----------------------------------------------------------------------------------------------


def child_group_kwargs() -> dict[str, Any]:
    """Arguments for ``subprocess.Popen``/``asyncio.create_subprocess_exec`` that start a child in its own group,
    without a console window on Windows."""
    if sys.platform == "win32":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW}
    return {"start_new_session": True}


# The CUDA component's folder (Windows: <components>\\cuda), set by the desktop app where that component exists.
GGML_CUDA_DIR_ENV: Final = "SAURI_GGML_CUDA_DIR"
GGML_CUDA_LIBRARY: Final = "ggml-cuda.dll" if sys.platform == "win32" else "libggml-cuda.so"
_LIBRARY_PATH_ENV: Final = "PATH" if sys.platform == "win32" else "LD_LIBRARY_PATH"


def ggml_backend_launch(
    project: Literal["whisper", "llama"], environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """``cwd`` and ``env`` for a whisper.cpp or llama.cpp program, so that it loads the installed CUDA component.

    ggml looks for its backends in the program's folder and then in the working folder, CUDA before Vulkan; the
    component stays in Sauri's components folder (an update replaces the program's), so the program runs from
    ``<component>/<project>`` with the component's runtime libraries first on the library path (design D7).
    Empty when the component is not installed: the program starts as before.
    """
    source = os.environ if environ is None else environ
    root = source.get(GGML_CUDA_DIR_ENV)
    if not root:
        return {}
    folder = Path(root) / project
    if not (folder / GGML_CUDA_LIBRARY).is_file():
        return {}
    env = dict(source)
    env[_LIBRARY_PATH_ENV] = os.pathsep.join(part for part in (root, env.get(_LIBRARY_PATH_ENV)) if part)
    return {"cwd": str(folder), "env": env}


class ProcessTree:
    """A child and everything it starts: its process group on POSIX, a Job Object on Windows.

    On Windows the job dies with its last handle, so the helpers also go away when this process dies.
    """

    def __init__(self, pid: int) -> None:
        self.pid = pid
        self._job: int | None = None
        if sys.platform == "win32":
            self._job = _job_for(pid)

    def terminate(self) -> None:
        """Ask the tree to stop (SIGTERM to the group). Windows has no such request: the job is ended."""
        if sys.platform == "win32":
            self._end()
        else:
            os.killpg(self.pid, signal.SIGTERM)

    def kill(self) -> None:
        """End the whole tree now. Raises ProcessLookupError on POSIX when the group is gone, like ``killpg``."""
        if sys.platform == "win32":
            self._end()
        else:
            os.killpg(self.pid, signal.SIGKILL)

    def close(self) -> None:
        if sys.platform == "win32" and self._job is not None:
            _kernel32.CloseHandle(self._job)
            self._job = None

    if sys.platform == "win32":

        def _end(self) -> None:
            if self._job is not None and _kernel32.TerminateJobObject(self._job, 1):
                return
            # No job (it could not be created): end the tree by its process id.
            subprocess.run(
                ["taskkill", "/PID", str(self.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW, check=False,
            )


if sys.platform == "win32":

    def _job_for(pid: int) -> int | None:
        """A Job Object holding ``pid`` that kills everything in it when its handle closes; None when refused."""
        job = _kernel32.CreateJobObjectW(None, None)
        if not job:
            logger.warning("process_tree_job_unavailable step=create")
            return None
        limits = _ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        process = _kernel32.OpenProcess(_PROCESS_SET_QUOTA | _PROCESS_TERMINATE, False, pid)
        ok = bool(process) and bool(
            _kernel32.SetInformationJobObject(
                job, _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, ctypes.byref(limits), ctypes.sizeof(limits),
            )
        ) and bool(_kernel32.AssignProcessToJobObject(job, process))
        if process:
            _kernel32.CloseHandle(process)
        if not ok:
            _kernel32.CloseHandle(job)
            logger.warning("process_tree_job_unavailable step=assign")
            return None
        return int(job)


# --- orderly shutdown ----------------------------------------------------------------------------------------


def install_shutdown(loop: asyncio.AbstractEventLoop, callback: Callable[[], None]) -> None:
    """Run ``callback`` once, on ``loop``, when the process is asked to stop.

    POSIX: SIGINT and SIGTERM. Windows: Ctrl+C and Ctrl+Break. Anywhere, with ``SAURI_STOP_ON_STDIN_EOF=1``: the
    end of ``stdin``, which is how the desktop app stops a service on Windows and what a service sees when the app
    dies. Must be called from the main thread.
    """
    done = False

    def fire() -> None:
        nonlocal done
        if not done:
            done = True
            callback()

    if sys.platform == "win32":

        def handler(_signum: int, _frame: object) -> None:
            loop.call_soon_threadsafe(fire)

        signal.signal(signal.SIGINT, handler)
        signal.signal(signal.SIGBREAK, handler)
    else:
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, fire)
    if os.environ.get(STOP_ON_STDIN_EOF_ENV) == "1":

        def from_thread() -> None:
            loop.call_soon_threadsafe(fire)

        _watch_stdin(from_thread)


_watching_for_uvicorn = False


def watch_stdin_for_shutdown() -> None:
    """For a uvicorn service: with ``SAURI_STOP_ON_STDIN_EOF=1``, the end of ``stdin`` stops it as Ctrl+C would,
    through uvicorn's own orderly shutdown. Call it from the app's lifespan; later calls do nothing."""
    global _watching_for_uvicorn
    if _watching_for_uvicorn or os.environ.get(STOP_ON_STDIN_EOF_ENV) != "1":
        return
    _watching_for_uvicorn = True
    _watch_stdin(lambda: signal.raise_signal(signal.SIGINT))


def _watch_stdin(on_eof: Callable[[], None]) -> None:
    stream = sys.stdin.buffer if sys.stdin is not None else None

    def wait() -> None:
        try:
            if stream is not None and not _wait_for_pipe_end(stream.fileno()):
                while stream.read(4096):
                    pass
        except (OSError, ValueError):
            pass
        on_eof()

    threading.Thread(target=wait, name="stop-on-stdin-eof", daemon=True).start()


if sys.platform == "win32":
    _ERROR_BROKEN_PIPE: Final = 109
    _ERROR_NO_DATA: Final = 232
    _PIPE_POLL_SECONDS: Final = 0.2

    _kernel32.PeekNamedPipe.argtypes = [
        wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD,
    ]
    _kernel32.PeekNamedPipe.restype = wintypes.BOOL

    def _wait_for_pipe_end(fd: int) -> bool:
        """Return when the pipe on ``fd`` is closed; False at once when ``fd`` is not a pipe.

        Never a blocking read: on the libuv named pipe the app gives as stdin, a pending read makes
        GetFileInformationByHandle, SetFilePointerEx and GetFileSizeEx on it wait, and a DLL loaded meanwhile queries
        them under the loader lock, so the whole process hangs (the speaker engine importing numpy). Peeking does not
        wait as long as no read is pending.
        """
        handle = msvcrt.get_osfhandle(fd)
        first = True
        while True:
            available = wintypes.DWORD()
            if not _kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(available), None):
                error = ctypes.get_last_error()
                if error in (_ERROR_BROKEN_PIPE, _ERROR_NO_DATA):
                    return True
                if first:
                    return False
                raise OSError(error, "PeekNamedPipe failed")
            first = False
            if available.value:
                os.read(fd, available.value)  # only what is there: returns at once
            else:
                time.sleep(_PIPE_POLL_SECONDS)

else:

    def _wait_for_pipe_end(fd: int) -> bool:
        """Elsewhere a blocking read does not hold the process up: the caller reads until the end."""
        return False
