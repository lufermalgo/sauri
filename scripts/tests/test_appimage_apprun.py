"""The AppImage's AppRun (desktop/linux/AppRun.sh, filled by package-appimage.mjs) checks the system before Electron.

Each case runs the filled script with stand-ins for getconf, unshare and ldd on PATH and a fake ``sauri`` that
prints its arguments, so what AppRun would launch, or the message it gives instead, can be read back.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")
BASH = shutil.which("bash")

pytestmark = pytest.mark.skipif(NODE is None or BASH is None, reason="needs Node and bash")


@pytest.fixture(scope="module")
def apprun_text() -> str:
    script = (ROOT / "desktop" / "scripts" / "package-appimage.mjs").as_uri()
    done = subprocess.run(
        [NODE, "--input-type=module", "-e", f"const m = await import({json.dumps(script)}); process.stdout.write(m.appRunScript());"],
        capture_output=True, text=True, check=True, cwd=ROOT / "desktop",
    )
    return done.stdout


def locale_text(locale: str, key: str) -> str:
    return json.loads((ROOT / "desktop" / "src" / "locales" / f"{locale}.json").read_text())[f"appimage.{key}"]


def stub(folder: Path, name: str, body: str) -> None:
    path = folder / name
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)


def launch(tmp_path: Path, apprun_text: str, *, glibc: str = "2.39", userns: bool = True, missing: str = "",
           lang: str = "en_US.UTF-8") -> subprocess.CompletedProcess[str]:
    appdir = tmp_path / "Sauri.AppDir"
    appdir.mkdir()
    (appdir / "AppRun").write_text(apprun_text)
    (appdir / "AppRun").chmod(0o755)
    stub(appdir, "sauri", 'printf "launched:%s\\n" "$*"')
    tools = tmp_path / "tools"
    tools.mkdir()
    stub(tools, "getconf", f'echo "glibc {glibc}"')
    stub(tools, "unshare", "exit 0" if userns else "exit 1")
    stub(tools, "ldd", f'printf "\\t{missing} => not found\\n"' if missing else 'printf "\\tlibc.so.6 => /lib/libc.so.6\\n"')
    for name in ("awk", "sort", "head", "paste", "sed", "dirname", "readlink", "cat", "printf"):
        found = shutil.which(name)
        if found:
            (tools / name).symlink_to(found)
    env = {"PATH": str(tools), "LANG": lang, "APPDIR": str(appdir), "HOME": str(tmp_path)}
    return subprocess.run([BASH, str(appdir / "AppRun"), "--remote-debugging-port=9333"], capture_output=True,
                          text=True, env=env, check=False)


def test_a_capable_system_starts_sauri_with_its_arguments_and_the_sandbox_on(tmp_path: Path, apprun_text: str) -> None:
    done = launch(tmp_path, apprun_text)
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == "launched:--remote-debugging-port=9333"
    assert "--no-sandbox" not in done.stdout


def test_an_older_c_library_is_named_in_plain_words(tmp_path: Path, apprun_text: str) -> None:
    done = launch(tmp_path, apprun_text, glibc="2.31")
    assert done.returncode == 1
    assert "launched" not in done.stdout
    expected = locale_text("en", "glibc").replace("{found}", "2.31").replace("{needed}", "2.35")
    assert done.stderr.strip() == f"Sauri: {expected}"


def test_the_same_c_library_as_the_build_is_enough(tmp_path: Path, apprun_text: str) -> None:
    assert launch(tmp_path, apprun_text, glibc="2.35").returncode == 0


def test_without_user_namespaces_it_stops_instead_of_turning_the_sandbox_off(tmp_path: Path, apprun_text: str) -> None:
    done = launch(tmp_path, apprun_text, userns=False)
    assert done.returncode == 1
    assert "launched" not in done.stdout
    expected = locale_text("en", "sandbox").replace("{url}", "https://github.com/lufermalgo/sauri/issues")
    assert done.stderr.strip() == f"Sauri: {expected}"


def test_missing_desktop_libraries_are_listed(tmp_path: Path, apprun_text: str) -> None:
    done = launch(tmp_path, apprun_text, missing="libgtk-3.so.0")
    assert done.returncode == 1
    expected = locale_text("en", "libraries").replace("{list}", "libgtk-3.so.0")
    assert done.stderr.strip() == f"Sauri: {expected}"


def test_a_spanish_session_reads_spanish(tmp_path: Path, apprun_text: str) -> None:
    done = launch(tmp_path, apprun_text, glibc="2.28", lang="es_CO.UTF-8")
    expected = locale_text("es", "glibc").replace("{found}", "2.28").replace("{needed}", "2.35")
    assert done.stderr.strip() == f"Sauri: {expected}"
