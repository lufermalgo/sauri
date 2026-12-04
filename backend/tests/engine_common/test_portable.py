"""The operating-system primitives behave the same on macOS, Linux and Windows (Windows/Linux spec, W1)."""

from __future__ import annotations

import asyncio
import os
import signal
import stat
import subprocess
import sys
import textwrap
import threading
import time
from collections.abc import Callable
from pathlib import Path

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from sauri_engine_common import portable

ENGINE_COMMON = Path(portable.__file__).resolve().parents[1]
WINDOWS = sys.platform == "win32"


def python_child(code: str, **kwargs: object) -> subprocess.Popen[str]:
    env = {**os.environ, "PYTHONPATH": str(ENGINE_COMMON)}
    env.update(kwargs.pop("env", {}))  # type: ignore[arg-type]
    return subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(code)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env, **kwargs,  # type: ignore[call-overload]
    )


def alive(pid: int) -> bool:
    if WINDOWS:
        listing = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"], capture_output=True, text=True, check=False,
        )
        return f'"{pid}"' in listing.stdout
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # A zombie still answers kill(0): it counts as gone once its parent (this test) reaped it or it is a zombie.
    try:
        with open(f"/proc/{pid}/stat") as handle:
            return handle.read().split(")")[-1].split()[0] != "Z"
    except OSError:
        return True


def wait_dead(pid: int, seconds: float = 10) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not alive(pid):
            return True
        time.sleep(0.1)
    return False


# --- FileLock (P1) -------------------------------------------------------------------------------------------

HOLDER = """
    import os, sys
    from sauri_engine_common.portable import FileLock
    fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
    lock = FileLock(fd)
    print("locked" if lock.try_acquire() else "busy", flush=True)
    sys.stdin.read()
    lock.release()
    os.close(fd)
"""


def holder(path: Path) -> subprocess.Popen[str]:
    env = {**os.environ, "PYTHONPATH": str(ENGINE_COMMON)}
    return subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(HOLDER), str(path)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env,
    )


def test_a_lock_held_by_another_process_is_refused_until_it_is_released(tmp_path: Path) -> None:
    path = tmp_path / "login.lock"
    first = holder(path)
    assert first.stdout is not None and first.stdin is not None
    assert first.stdout.readline().strip() == "locked"
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        lock = portable.FileLock(fd)
        assert lock.try_acquire() is False
        first.stdin.close()
        first.wait(timeout=10)
        deadline = time.monotonic() + 5
        while not lock.try_acquire():
            assert time.monotonic() < deadline, "lock not handed over after the holder released it"
            time.sleep(0.05)
        second = holder(path)
        assert second.stdout is not None and second.stdin is not None
        assert second.stdout.readline().strip() == "busy"
        second.stdin.close()
        second.wait(timeout=10)
        lock.release()
    finally:
        os.close(fd)


def test_release_without_the_lock_does_nothing(tmp_path: Path) -> None:
    fd = os.open(tmp_path / "x.lock", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        portable.FileLock(fd).release()
    finally:
        os.close(fd)


# --- private files and links (P2) ----------------------------------------------------------------------------


@settings(max_examples=50, deadline=None)
@given(payload=st.binary(max_size=4096))
def test_bytes_written_through_open_nofollow_come_back_unchanged(tmp_path_factory: pytest.TempPathFactory,
                                                                 payload: bytes) -> None:
    path = tmp_path_factory.mktemp("nofollow") / "data.part"
    fd = portable.open_nofollow(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND)
    with os.fdopen(fd, "ab") as out:
        out.write(payload)
    assert path.read_bytes() == payload


def test_crlf_and_lf_are_never_translated(tmp_path: Path) -> None:
    path = tmp_path / "lines.bin"
    fd = portable.open_nofollow(path, os.O_WRONLY | os.O_CREAT)
    with os.fdopen(fd, "wb") as out:
        out.write(b"a\nb\r\nc")
    fd = portable.open_nofollow(path, os.O_RDONLY)
    with os.fdopen(fd, "rb") as handle:
        assert handle.read() == b"a\nb\r\nc"


def symlink_or_skip(link: Path, target: Path) -> None:
    try:
        link.symlink_to(target)
    except OSError:
        pytest.skip("this account may not create symbolic links")


def test_open_nofollow_refuses_a_link_and_leaves_its_target_alone(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.write_bytes(b"keep")
    link = tmp_path / "link"
    symlink_or_skip(link, target)
    assert portable.is_link(link)
    for flags in (os.O_RDONLY, os.O_WRONLY | os.O_CREAT | os.O_APPEND):
        with pytest.raises(OSError):
            portable.open_nofollow(link, flags)
    assert target.read_bytes() == b"keep"


def test_is_link_is_false_for_files_folders_and_missing_paths(tmp_path: Path) -> None:
    (tmp_path / "file").write_text("x")
    assert not portable.is_link(tmp_path / "file")
    assert not portable.is_link(tmp_path)
    assert not portable.is_link(tmp_path / "missing")


@pytest.mark.skipif(WINDOWS, reason="Windows limits access through the folder ACL, not file modes")
def test_private_files_and_folders_are_owner_only(tmp_path: Path) -> None:
    folder = tmp_path / "secrets"
    folder.mkdir(mode=0o755)
    portable.make_private_dir(folder)
    assert stat.S_IMODE(folder.stat().st_mode) == 0o700
    fd = os.open(folder / "value", os.O_WRONLY | os.O_CREAT, 0o644)
    try:
        portable.make_private(fd)
    finally:
        os.close(fd)
    assert stat.S_IMODE((folder / "value").stat().st_mode) == 0o600


# --- process trees (P3) --------------------------------------------------------------------------------------

PARENT_WITH_GRANDCHILD = """
    import subprocess, sys, time
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    print(child.pid, flush=True)
    time.sleep(120)
"""


def spawn_tree() -> tuple[subprocess.Popen[str], portable.ProcessTree, int]:
    process = subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(PARENT_WITH_GRANDCHILD)],
        stdout=subprocess.PIPE, text=True, **portable.child_group_kwargs(),
    )
    tree = portable.ProcessTree(process.pid)
    assert process.stdout is not None
    grandchild = int(process.stdout.readline())
    return process, tree, grandchild


def test_kill_ends_the_child_and_everything_it_started() -> None:
    process, tree, grandchild = spawn_tree()
    try:
        tree.kill()
        process.wait(timeout=10)
        assert wait_dead(grandchild)
    finally:
        tree.close()


def test_terminate_also_reaches_the_grandchildren() -> None:
    process, tree, grandchild = spawn_tree()
    try:
        tree.terminate()
        process.wait(timeout=10)
        assert wait_dead(grandchild)
    finally:
        tree.close()


@pytest.mark.skipif(not WINDOWS, reason="a Job Object only exists on Windows")
def test_closing_the_tree_handle_ends_what_is_left() -> None:
    process, tree, grandchild = spawn_tree()
    tree.close()
    process.wait(timeout=10)
    assert wait_dead(grandchild)


@pytest.mark.skipif(WINDOWS, reason="process groups are POSIX")
def test_the_child_leads_its_own_process_group() -> None:
    process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], **portable.child_group_kwargs())
    try:
        assert os.getpgid(process.pid) == process.pid
    finally:
        process.kill()
        process.wait()


# --- orderly shutdown (P4) -----------------------------------------------------------------------------------

STOPPABLE = """
    import asyncio
    from sauri_engine_common.portable import install_shutdown

    async def main():
        stop = asyncio.Event()
        calls = []
        def on_stop():
            calls.append(1)
            stop.set()
        install_shutdown(asyncio.get_running_loop(), on_stop)
        print("ready", flush=True)
        await stop.wait()
        await asyncio.sleep(0.3)  # a second request in this window must not run the callback again
        print("stopped", len(calls), flush=True)

    asyncio.run(main())
"""


def test_the_end_of_stdin_stops_the_process_once_when_asked() -> None:
    child = python_child(STOPPABLE, env={portable.STOP_ON_STDIN_EOF_ENV: "1"})
    assert child.stdout is not None and child.stdin is not None
    assert child.stdout.readline().strip() == "ready"
    child.stdin.close()
    assert child.wait(timeout=20) == 0
    assert child.stdout.read().strip() == "stopped 1"


def test_without_the_setting_stdin_eof_does_not_stop_the_process() -> None:
    env = {k: v for k, v in os.environ.items() if k != portable.STOP_ON_STDIN_EOF_ENV}
    child = subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(STOPPABLE)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True,
        env={**env, "PYTHONPATH": str(ENGINE_COMMON)},
        # Ctrl+Break reaches only a process group that shares this console (so no CREATE_NO_WINDOW here).
        **({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if WINDOWS else {"start_new_session": True}),
    )
    assert child.stdout is not None
    assert child.stdout.readline().strip() == "ready"
    time.sleep(1)
    assert child.poll() is None
    if WINDOWS:
        child.send_signal(signal.CTRL_BREAK_EVENT)
    else:
        child.send_signal(signal.SIGTERM)
    out, _ = child.communicate(timeout=20)
    assert out.strip() == "stopped 1"


@pytest.mark.skipif(WINDOWS, reason="POSIX signals")
@pytest.mark.parametrize("signals", [(signal.SIGTERM,), (signal.SIGINT,), (signal.SIGINT, signal.SIGTERM)])
def test_stop_signals_run_the_callback_exactly_once(signals: tuple[signal.Signals, ...]) -> None:
    child = python_child(STOPPABLE)
    assert child.stdout is not None
    assert child.stdout.readline().strip() == "ready"
    for sig in signals:
        child.send_signal(sig)
        time.sleep(0.05)
    out, _ = child.communicate(timeout=20)
    assert out.strip() == "stopped 1"


async def test_install_shutdown_in_process_keeps_the_callback_on_the_loop_thread() -> None:
    if WINDOWS:
        pytest.skip("signal handlers are covered by the child-process tests on Windows")
    loop = asyncio.get_running_loop()
    seen: list[bool] = []
    done = asyncio.Event()

    def on_stop() -> None:
        seen.append(True)
        done.set()

    portable.install_shutdown(loop, on_stop)
    try:
        os.kill(os.getpid(), signal.SIGTERM)
        await asyncio.wait_for(done.wait(), timeout=5)
        assert seen == [True]
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


QUERIES_STDIN_WHILE_WATCHED = """
    import os, sys, threading, time
    os.environ["SAURI_STOP_ON_STDIN_EOF"] = "1"
    from sauri_engine_common.portable import watch_stdin_for_shutdown

    watch_stdin_for_shutdown()
    time.sleep(0.5)  # the watcher is waiting on stdin by now
    # What a DLL's start-up code does while it is loaded (numpy's, in the speaker engine): ask about the handle.
    if sys.platform == "win32":
        import ctypes, msvcrt
        def query():
            ctypes.windll.kernel32.GetFileInformationByHandle(msvcrt.get_osfhandle(0), ctypes.create_string_buffer(64))
    else:
        def query():
            os.fstat(0)
    probe = threading.Thread(target=query, daemon=True)
    probe.start()
    probe.join(10)
    print("blocked" if probe.is_alive() else "queried", flush=True)
    if probe.is_alive():
        os._exit(1)
    for _ in range(300):  # stdin's end then stops it (short sleeps: the stop arrives as SIGINT between them)
        time.sleep(0.1)
"""


def app_like_stdin() -> tuple[int, Callable[[], None]]:
    """Stdin as the app hands it to its services: on Windows a libuv pipe (a named pipe whose child end is
    synchronous, unlike an anonymous pipe); elsewhere a plain pipe. Returns the child's stdin and how to close it."""
    if not WINDOWS:
        return subprocess.PIPE, lambda: None
    import ctypes
    import msvcrt
    import uuid
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateNamedPipeW.restype = wintypes.HANDLE
    kernel32.CreateFileW.restype = wintypes.HANDLE
    name = rf"\\.\pipe\sauri-test-{uuid.uuid4().hex}"
    pipe_access_duplex, file_flag_overlapped, first_instance = 0x3, 0x40000000, 0x00080000
    server = kernel32.CreateNamedPipeW(
        name, pipe_access_duplex | file_flag_overlapped | first_instance, 0, 1, 65536, 65536, 0, None,
    )
    generic_read, generic_write, open_existing = 0x80000000, 0x40000000, 3
    client = kernel32.CreateFileW(name, generic_read | generic_write, 0, None, open_existing, 0, None)
    assert server and client and server != -1 and client != -1
    fd = msvcrt.open_osfhandle(client, os.O_RDONLY)

    def close() -> None:
        os.close(fd)
        kernel32.CloseHandle(wintypes.HANDLE(server))

    return fd, close


def test_the_process_can_still_query_stdin_while_its_end_is_awaited() -> None:
    stdin, close = app_like_stdin()
    env = {**os.environ, "PYTHONPATH": str(ENGINE_COMMON)}
    child = subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(QUERIES_STDIN_WHILE_WATCHED)], stdin=stdin, stdout=subprocess.PIPE,
        text=True, env=env,
    )
    stdout = child.stdout
    assert stdout is not None
    closed = False
    try:
        lines: list[str] = []
        reader = threading.Thread(target=lambda: lines.append(stdout.readline().strip()), daemon=True)
        reader.start()
        reader.join(timeout=30)
        assert lines == ["queried"], "querying stdin waited behind the stop watcher's read"
        if child.stdin is not None:
            child.stdin.close()
        close()
        closed = True
        child.wait(timeout=20)  # the end of stdin stopped it
    finally:
        if child.poll() is None:
            child.kill()
        if not closed:
            close()


UVICORN_APP = """
    from contextlib import asynccontextmanager
    from fastapi import FastAPI
    from sauri_engine_common.portable import watch_stdin_for_shutdown

    @asynccontextmanager
    async def lifespan(_app):
        watch_stdin_for_shutdown()
        print("serving", flush=True)
        yield
        print("stopped in order", flush=True)

    app = FastAPI(lifespan=lifespan)
"""


def test_a_uvicorn_service_stops_in_order_when_stdin_ends(tmp_path: Path) -> None:
    (tmp_path / "stdin_app.py").write_text(textwrap.dedent(UVICORN_APP))
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(ENGINE_COMMON), str(tmp_path)]),
           portable.STOP_ON_STDIN_EOF_ENV: "1"}
    child = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "stdin_app:app", "--host", "127.0.0.1", "--port", "0"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env,
    )
    assert child.stdout is not None and child.stdin is not None
    lines: list[str] = []
    for line in child.stdout:
        lines.append(line)
        if "serving" in line:
            break
    child.stdin.close()
    assert child.wait(timeout=30) == 0
    lines += child.stdout.readlines()
    assert any("stopped in order" in line for line in lines), "".join(lines)



# --- the CUDA component (design D7) ----------------------------------------------------------------------------


def _cuda_component(root: Path, *projects: str) -> Path:
    for project in projects:
        (root / project).mkdir(parents=True)
        (root / project / portable.GGML_CUDA_LIBRARY).write_bytes(b"stand-in")
    return root


def test_without_the_cuda_component_a_ggml_program_starts_as_before(tmp_path: Path) -> None:
    assert portable.ggml_backend_launch("whisper", {}) == {}
    assert portable.ggml_backend_launch("whisper", {portable.GGML_CUDA_DIR_ENV: str(tmp_path / "cuda")}) == {}
    # Only llama.cpp's backend present: whisper.cpp's programs keep their own folder.
    root = _cuda_component(tmp_path / "cuda", "llama")
    assert portable.ggml_backend_launch("whisper", {portable.GGML_CUDA_DIR_ENV: str(root)}) == {}


def test_with_the_cuda_component_a_ggml_program_runs_from_its_backend_folder_with_the_component_libraries_first(
    tmp_path: Path,
) -> None:
    root = _cuda_component(tmp_path / "cuda", "whisper", "llama")
    library_path = "PATH" if sys.platform == "win32" else "LD_LIBRARY_PATH"
    environ = {portable.GGML_CUDA_DIR_ENV: str(root), library_path: "elsewhere", "KEPT": "yes"}
    launch = portable.ggml_backend_launch("llama", environ)
    assert launch["cwd"] == str(root / "llama")
    assert launch["env"][library_path] == os.pathsep.join([str(root), "elsewhere"])
    assert launch["env"]["KEPT"] == "yes"
    assert environ[library_path] == "elsewhere"  # the engine's own environment is left as it was
    alone = portable.ggml_backend_launch("whisper", {portable.GGML_CUDA_DIR_ENV: str(root)})
    assert alone["env"][library_path] == str(root)
