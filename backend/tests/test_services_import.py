"""Every service the desktop app starts imports on this operating system (Windows/Linux spec, Requirement 8.8)."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
ENGINES = ("host-engine", "asr-engine", "diar-engine", "llm-engine")


def run_import(code: str, cwd: Path, extra_path: list[Path]) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(str(path) for path in extra_path)}
    return subprocess.run(
        [sys.executable, "-c", code], cwd=cwd, env=env, capture_output=True, text=True, timeout=120, check=False,
    )


@pytest.mark.parametrize("engine", ENGINES)
def test_each_native_engine_imports(engine: str) -> None:
    folder = BACKEND / engine
    done = run_import("import native_main", folder, [BACKEND / "engine-common", folder])
    assert done.returncode == 0, done.stderr[-2000:]


@pytest.mark.parametrize("module", ["app.main", "app.worker"])
def test_the_api_and_the_worker_import(module: str) -> None:
    done = run_import(f"import {module}", BACKEND, [BACKEND])
    assert done.returncode == 0, done.stderr[-2000:]
