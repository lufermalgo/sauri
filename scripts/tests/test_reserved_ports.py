"""desktop/linux/reserved-ports.sh merges Sauri's port block into the system-wide reserved list (D-010)."""

import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "desktop" / "linux" / "reserved-ports.sh"


def run(action: str, value: str) -> str:
    result = subprocess.run(["sh", str(SCRIPT), action, value], capture_output=True, text=True, check=True)
    return result.stdout.strip()


@pytest.mark.parametrize(
    ("current", "expected"),
    [
        ("", "41750-41759"),
        ("8080", "8080,41750-41759"),
        ("8080,9000-9010", "8080,9000-9010,41750-41759"),
        ("50000,41755", "41750-41759,50000"),  # a port inside our block is absorbed, not duplicated
        ("41700-41760", "41700-41760"),  # already covered: unchanged
        ("41740-41749", "41740-41759"),  # touching ranges join
        ("41760", "41750-41760"),
        (" 9000-9010 , 8080 ", "8080,9000-9010,41750-41759"),
    ],
)
def test_add_keeps_every_other_reservation(current: str, expected: str) -> None:
    assert run("add", current) == expected


@pytest.mark.parametrize(
    ("current", "expected"),
    [
        ("41750-41759", ""),
        ("8080,41750-41759", "8080"),
        ("8080,9000-9010,41750-41759,50000", "8080,9000-9010,50000"),
        ("41700-41800", "41700-41749,41760-41800"),  # another package's wider range keeps its outer parts
        ("8080", "8080"),  # nothing of ours: unchanged
        ("", ""),
    ],
)
def test_remove_takes_back_only_our_block(current: str, expected: str) -> None:
    assert run("remove", current) == expected


def test_add_then_remove_restores_the_other_reservations() -> None:
    before = "8080,9000-9010,50000"
    assert run("remove", run("add", before)) == before


def test_add_is_idempotent() -> None:
    once = run("add", "8080")
    assert run("add", once) == once


@pytest.mark.parametrize("value", ["abc", "80;81", "1-2-3"])
def test_rejects_a_value_it_cannot_read(value: str) -> None:
    result = subprocess.run(["sh", str(SCRIPT), "add", value], capture_output=True, text=True)
    assert result.returncode != 0


# --- install / uninstall against a fake sysctl ------------------------------------------------------

FAKE_SYSCTL = """#!/bin/sh
# -n KEY prints the value; -q -w KEY=VALUE stores it; FAKE_SYSCTL_REFUSE makes -w fail like a container.
state="$FAKE_SYSCTL_STATE"
if [ "$1" = "-n" ]; then cat "$state" 2>/dev/null; exit 0; fi
[ -z "$FAKE_SYSCTL_REFUSE" ] || exit 1
printf '%s' "${3#*=}" > "$state"
"""


@pytest.fixture
def system(tmp_path: Path) -> dict[str, str]:
    sysctl = tmp_path / "sysctl"
    sysctl.write_text(FAKE_SYSCTL)
    sysctl.chmod(0o755)
    return {
        "PATH": "/usr/bin:/bin",
        "SAURI_SYSCTL": str(sysctl),
        "SAURI_SYSCTL_DIR": str(tmp_path / "sysctl.d"),
        "FAKE_SYSCTL_STATE": str(tmp_path / "value"),
    }


def package(action: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["sh", str(SCRIPT), action], capture_output=True, text=True, env=env, check=True)


def test_install_merges_with_other_packages_and_uninstall_restores_them(system: dict[str, str]) -> None:
    state = Path(system["FAKE_SYSCTL_STATE"])
    drop_in = Path(system["SAURI_SYSCTL_DIR"]) / "60-sauri-ports.conf"
    state.write_text("8080,9000-9010")  # another package's reservation
    package("install", system)
    assert state.read_text() == "8080,9000-9010,41750-41759"
    assert drop_in.read_text().splitlines()[-1] == "net.ipv4.ip_local_reserved_ports = 8080,9000-9010,41750-41759"
    package("install", system)  # reinstalling changes nothing
    assert state.read_text() == "8080,9000-9010,41750-41759"
    package("uninstall", system)
    assert state.read_text() == "8080,9000-9010"
    assert not drop_in.exists()


def test_install_on_an_empty_system_and_uninstall(system: dict[str, str]) -> None:
    state = Path(system["FAKE_SYSCTL_STATE"])
    package("install", system)
    assert state.read_text() == "41750-41759"
    package("uninstall", system)
    assert state.read_text() == ""


def test_a_system_that_refuses_the_change_still_installs(system: dict[str, str]) -> None:
    refused = {**system, "FAKE_SYSCTL_REFUSE": "1"}
    result = package("install", refused)
    assert "next boot" in result.stderr
    assert (Path(system["SAURI_SYSCTL_DIR"]) / "60-sauri-ports.conf").exists()
    assert package("uninstall", refused).returncode == 0
