"""The AppImage's AppRun (desktop/linux/AppRun.sh, filled by package-appimage.mjs) checks the system before Electron.

Each case runs the filled script with stand-ins for getconf, unshare and ldd on PATH and a fake ``sauri`` that
prints its arguments, so what AppRun would launch, or the message it gives instead, can be read back.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import time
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


def prepare(tmp_path: Path, apprun_text: str, *, glibc: str = "2.39", userns: bool = True, missing: str = "",
            lang: str = "en_US.UTF-8", appdir_name: str = "Sauri.AppDir",
            sauri: str = 'printf "launched:%s\\n" "$*"') -> tuple[Path, dict[str, str]]:
    appdir = tmp_path / appdir_name
    appdir.mkdir()
    (appdir / "AppRun").write_text(apprun_text)
    (appdir / "AppRun").chmod(0o755)
    stub(appdir, "sauri", sauri)
    tools = tmp_path / "tools"
    tools.mkdir()
    stub(tools, "getconf", f'echo "glibc {glibc}"')
    stub(tools, "unshare", "exit 0" if userns else "exit 1")
    stub(tools, "ldd", f'printf "\\t{missing} => not found\\n"' if missing else 'printf "\\tlibc.so.6 => /lib/libc.so.6\\n"')
    for name in ("awk", "sort", "head", "paste", "sed", "dirname", "readlink", "cat", "printf", "ps", "sleep", "touch"):
        found = shutil.which(name)
        if found:
            (tools / name).symlink_to(found)
    return appdir, {"PATH": str(tools), "LANG": lang, "APPDIR": str(appdir), "HOME": str(tmp_path)}


def launch(tmp_path: Path, apprun_text: str, **options: str | bool) -> subprocess.CompletedProcess[str]:
    appdir, env = prepare(tmp_path, apprun_text, **options)  # type: ignore[arg-type]
    return subprocess.run([BASH, str(appdir / "AppRun"), "--remote-debugging-port=9333"], capture_output=True,
                          text=True, env=env, check=False)


# A Sauri that runs until it is asked to stop, and records that it stopped cleanly.
LONG_RUNNING_SAURI = """touch "$HOME/started"
trap 'touch "$HOME/stopped"; exit 0' TERM
while :; do sleep 0.1; done"""


def wait_for(path: Path, seconds: float = 15) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(0.05)
    return False


def start_extracted(tmp_path: Path, apprun_text: str) -> subprocess.Popen[str]:
    """Like the AppImage runtime run extracted: it starts AppRun as its child and waits, passing no signal on."""
    appdir, env = prepare(tmp_path, apprun_text, appdir_name="appimage_extracted_0123abcd", sauri=LONG_RUNNING_SAURI)
    runtime = subprocess.Popen([BASH, "-c", f'"{BASH}" "{appdir}/AppRun" & wait'], env=env, text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert wait_for(tmp_path / "started"), "Sauri did not start"
    return runtime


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


def test_run_extracted_a_stop_sent_to_the_runtime_still_stops_sauri_cleanly(tmp_path: Path, apprun_text: str) -> None:
    runtime = start_extracted(tmp_path, apprun_text)
    runtime.send_signal(signal.SIGTERM)  # as a task manager or a script would: only the AppImage's own process
    runtime.wait(timeout=15)
    assert wait_for(tmp_path / "stopped"), "Sauri kept running after the runtime stopped"


def test_run_extracted_a_stop_sent_to_apprun_reaches_sauri(tmp_path: Path, apprun_text: str) -> None:
    runtime = start_extracted(tmp_path, apprun_text)
    try:
        apprun = int(subprocess.run(["pgrep", "-P", str(runtime.pid)], capture_output=True, text=True,
                                    check=True).stdout.split()[0])
        os.kill(apprun, signal.SIGTERM)
        assert wait_for(tmp_path / "stopped"), "Sauri did not get the stop"
        assert runtime.wait(timeout=15) == 0
    finally:
        runtime.kill()
