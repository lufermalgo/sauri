"""The Windows runtime build unpacks zip archives without unzip, which the runner's Git Bash no longer has."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "desktop" / "scripts" / "build-runtime-windows.sh"


def _helper() -> str:
    match = re.search(r"^unzip_to\(\) \{.*?^\}$", SCRIPT.read_text(encoding="utf-8"), re.S | re.M)
    assert match, "unzip_to helper not found in build-runtime-windows.sh"
    return match.group(0)


def _run_unzip_to(tmp_path: Path, archive: Path, dest: Path) -> subprocess.CompletedProcess[bytes]:
    shims = tmp_path / "shims"
    shims.mkdir(exist_ok=True)
    # The build calls the runner's `python`; point it at this interpreter so the test runs anywhere.
    if not (shims / "python").exists():
        (shims / "python").symlink_to(sys.executable)
    script = f'set -euo pipefail\nwin() {{ printf "%s" "$1"; }}\n{_helper()}\nunzip_to "$1" "$2"\n'
    env = {**os.environ, "PATH": f"{shims}{os.pathsep}{os.environ['PATH']}"}
    return subprocess.run(["bash", "-c", script, "test", str(archive), str(dest)], env=env, capture_output=True)


def test_windows_build_scripts_never_call_unzip() -> None:
    for script in sorted((ROOT / "desktop" / "scripts").glob("*windows*.sh")):
        for number, line in enumerate(script.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            assert not re.search(r"(^|[\s;&|(])unzip\s", code), f"{script.name}:{number}: {line.strip()}"


def test_unzip_to_keeps_the_archive_layout(tmp_path: Path) -> None:
    archive = tmp_path / "pg.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("pgsql/bin/postgres.exe", "synthetic")
        zf.writestr("pgsql/share/timezone/UTC", "synthetic")
    dest = tmp_path / "unpack"
    dest.mkdir()
    result = _run_unzip_to(tmp_path, archive, dest)
    assert result.returncode == 0, result.stderr.decode()
    assert (dest / "pgsql" / "bin" / "postgres.exe").read_text() == "synthetic"
    assert (dest / "pgsql" / "share" / "timezone" / "UTC").is_file()


def test_unzip_to_fails_on_a_broken_archive(tmp_path: Path) -> None:
    broken = tmp_path / "broken.zip"
    broken.write_bytes(b"not a zip")
    assert _run_unzip_to(tmp_path, broken, tmp_path / "out").returncode != 0
