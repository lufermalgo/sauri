"""Verify the actual sleep inhibitor is reaped on success and failure."""

import os
import sys
from pathlib import Path

import pytest
from sauri_engine_common.keep_awake import KeepAwake


@pytest.mark.skipif(sys.platform != "darwin", reason="caffeinate is macOS-only")
@pytest.mark.parametrize("fail", [False, True])
def test_caffeinate_is_reaped(fail: bool) -> None:
    guard = KeepAwake()
    try:
        with guard:
            assert guard.process is not None
            assert guard.process.args == ["caffeinate", "-i", "-w", str(os.getpid())]
            pid = guard.process.pid
            os.kill(pid, 0)
            if fail:
                raise ValueError("synthetic failure")
    except ValueError:
        assert fail
    assert guard.process.poll() is not None
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_linux_without_systemd_inhibit_runs_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setenv("PATH", "/nonexistent")
    with KeepAwake() as guard:
        assert guard.process is None


def test_other_platforms_run_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "win32")
    with KeepAwake() as guard:
        assert guard.process is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell stand-in")
@pytest.mark.parametrize("fail", [False, True])
def test_linux_holds_a_logind_lock_and_reaps_it(
    fail: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # A stand-in for systemd-inhibit that holds on until it is stopped (the real one waits for its command).
    stand_in = tmp_path / "systemd-inhibit"
    stand_in.write_text("#!/bin/sh\nexec sleep 60\n")
    stand_in.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path}:/usr/bin:/bin")
    monkeypatch.setattr(sys, "platform", "linux")
    guard = KeepAwake()
    try:
        with guard:
            assert guard.process is not None
            args = guard.process.args
            assert args[0] == str(stand_in)
            assert "--what=sleep:idle" in args and "--mode=block" in args
            assert args[-3:] == [f"--pid={os.getpid()}", "-f", "/dev/null"]
            pid = guard.process.pid
            os.kill(pid, 0)
            if fail:
                raise ValueError("synthetic failure")
    except ValueError:
        assert fail
    assert guard.process.poll() is not None
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.skipif(sys.platform != "win32", reason="SetThreadExecutionState is Windows-only")
@pytest.mark.parametrize("fail", [False, True])
def test_windows_holds_the_request_only_inside_the_block(fail: bool) -> None:
    guard = KeepAwake()
    try:
        with guard:
            holder = guard._holder
            assert holder is not None and holder.is_alive()
            if fail:
                raise ValueError("synthetic failure")
    except ValueError:
        assert fail
    assert guard._holder is None and not holder.is_alive()
