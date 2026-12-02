"""Low-memory mode: below 16 GiB, unless SAURI_LOW_MEMORY says otherwise."""

from __future__ import annotations

import sys

import pytest
from sauri_engine_common import memory


@pytest.mark.parametrize(("gib", "low"), [(0, False), (4, True), (8, True), (15.99, True), (16, False), (24, False)])
def test_low_memory_is_a_known_memory_below_16_gib_on_a_mac(gib: float, low: bool) -> None:
    assert memory.is_low_memory(gib, "Darwin") is low


@pytest.mark.parametrize("system", ["Windows", "Linux"])
@pytest.mark.parametrize(
    ("gib", "low"), [(0, False), (8, True), (15.2, True), (15.3, False), (15.6, False), (16, False)]
)
def test_a_pc_sold_with_16_gb_is_not_low_memory(system: str, gib: float, low: bool) -> None:
    assert memory.is_low_memory(gib, system) is low


def test_a_mac_keeps_no_margin_and_a_pc_three_quarters_of_a_gib() -> None:
    assert memory.meets_memory(15.9, 16, "Darwin") is False
    assert memory.meets_memory(15.25, 16, "Windows") is True
    assert memory.meets_memory(15.24, 16, "Linux") is False


@pytest.mark.skipif(sys.platform != "win32", reason="GlobalMemoryStatusEx is Windows'")
def test_windows_reads_its_physical_memory() -> None:
    assert memory.memory_bytes() > 2 * memory.GIB


def test_an_unreadable_windows_memory_is_unknown_not_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(memory.platform, "system", lambda: "Windows")
    if sys.platform != "win32":
        assert memory.memory_bytes() == 0


def test_the_mode_follows_the_memory_of_this_computer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SAURI_LOW_MEMORY", raising=False)
    monkeypatch.setattr(memory, "memory_bytes", lambda: 8 * memory.GIB)
    assert memory.low_memory_mode() is True
    monkeypatch.setattr(memory, "memory_bytes", lambda: 16 * memory.GIB)
    assert memory.low_memory_mode() is False
    monkeypatch.setattr(memory, "memory_bytes", lambda: 0)  # unknown memory keeps the normal behavior
    assert memory.low_memory_mode() is False


@pytest.mark.parametrize(("value", "low"), [("1", True), ("on", True), ("0", False), ("off", False)])
def test_sauri_low_memory_forces_the_mode_either_way(monkeypatch: pytest.MonkeyPatch, value: str, low: bool) -> None:
    monkeypatch.setenv("SAURI_LOW_MEMORY", value)
    monkeypatch.setattr(memory, "memory_bytes", lambda: (24 if low else 8) * memory.GIB)
    assert memory.low_memory_mode() is low


def test_an_unreadable_override_falls_back_to_the_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SAURI_LOW_MEMORY", "maybe")
    monkeypatch.setattr(memory, "memory_bytes", lambda: 8 * memory.GIB)
    assert memory.low_memory_mode() is True
