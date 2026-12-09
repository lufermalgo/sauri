"""Helper programs never outlive their job (#1166)."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
from sauri_engine_common import cancellation, process_group

# Python children instead of `sh`, so the same tests run on Windows (Job Objects) as on macOS and Linux.
PY = sys.executable


def with_grandchild(pid_file: Path) -> list[str]:
    """A helper that starts a 60 s grandchild, writes its process id and waits for it."""
    code = (
        "import subprocess, sys; "
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
        f"open({str(pid_file)!r}, 'w').write(str(child.pid)); child.wait()"
    )
    return [PY, "-c", code]


def alive(pid: int) -> bool:
    if sys.platform == "win32":  # os.kill(pid, 0) would send Ctrl+C there
        listing = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"], capture_output=True, text=True, check=False,
        )
        return f'"{pid}"' in listing.stdout
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def wait_dead(pid: int, seconds: float = 5) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not alive(pid):
            return True
        time.sleep(0.05)
    return False


def test_run_captures_output_like_subprocess_run():
    code = "import sys; print('out'); print('err', file=sys.stderr)"
    done = process_group.run([PY, "-c", code], timeout=10, text=True)
    assert (done.returncode, done.stdout, done.stderr) == (0, "out\n", "err\n")


def test_a_failing_helper_raises_with_its_exit_code_and_stderr():
    with pytest.raises(subprocess.CalledProcessError) as error:
        process_group.run([PY, "-c", "import sys; sys.stderr.buffer.write(b'private\\n'); sys.exit(3)"], timeout=10)
    assert error.value.returncode == 3 and error.value.stderr == b"private\n"


def test_the_time_limit_kills_the_helper_and_its_children(tmp_path: Path):
    pid_file = tmp_path / "child.pid"
    started = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        process_group.run(with_grandchild(pid_file), timeout=1)
    assert time.monotonic() - started < 10
    assert wait_dead(int(pid_file.read_text()))


def test_a_caller_that_leaves_kills_the_whole_group_at_once(tmp_path: Path):
    pid_file = tmp_path / "child.pid"
    left = threading.Event()
    token = cancellation.bind(left)
    threading.Timer(1.0, left.set).start()
    try:
        started = time.monotonic()
        with pytest.raises(cancellation.JobCancelled):
            process_group.run(with_grandchild(pid_file), timeout=120)
        assert time.monotonic() - started < 10
    finally:
        cancellation.unbind(token)
    assert wait_dead(int(pid_file.read_text()))
    assert not process_group._live


def test_shutdown_kills_every_helper_still_running(tmp_path: Path):
    pid_file = tmp_path / "child.pid"
    outcome: list[BaseException] = []

    def job() -> None:
        try:
            process_group.run(with_grandchild(pid_file), timeout=120)
        except BaseException as exc:  # noqa: BLE001 - recorded for the assertion
            outcome.append(exc)

    thread = threading.Thread(target=job)
    thread.start()
    while not pid_file.exists() or not pid_file.read_text().strip():
        time.sleep(0.05)
    process_group.kill_all()
    thread.join(10)
    assert not thread.is_alive()
    assert wait_dead(int(pid_file.read_text()))


def test_the_helper_gets_the_environment_it_is_given():
    env = {"SAURI_TEST_ENV": "given", "PATH": os.environ["PATH"]}
    if "SYSTEMROOT" in os.environ:  # Windows cannot start a process without it
        env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
    code = "import os; print(os.environ['SAURI_TEST_ENV'])"
    done = process_group.run([PY, "-c", code], timeout=10, text=True, env=env)
    assert done.stdout == "given\n"


def test_a_ggml_helper_runs_from_the_cuda_component_with_its_libraries_on_the_path(tmp_path: Path, monkeypatch):
    from sauri_engine_common import portable

    root = tmp_path / "cuda"
    (root / "whisper").mkdir(parents=True)
    (root / "whisper" / portable.GGML_CUDA_LIBRARY).write_bytes(b"stand-in")
    monkeypatch.setenv(portable.GGML_CUDA_DIR_ENV, str(root))
    variable = "PATH" if sys.platform == "win32" else "LD_LIBRARY_PATH"
    code = f"import os; print(os.getcwd()); print(os.environ[{variable!r}].split(os.pathsep)[0])"
    done = process_group.run([PY, "-c", code], timeout=10, text=True, **portable.ggml_backend_launch("whisper"))
    cwd, first = done.stdout.splitlines()
    assert Path(cwd).resolve() == (root / "whisper").resolve()
    assert Path(first) == root
