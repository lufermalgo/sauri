"""Hardware detection for the local model recommendation (read-only, no network)."""

from __future__ import annotations

import os
import platform
import shutil
import time
from pathlib import Path
from typing import Final

from sauri_engine_common.accel import Acceleration, Level
from sauri_engine_common.accel import detect as detect_acceleration
from sauri_engine_common.memory import GIB, memory_bytes
from sauri_engine_common.recommend import HardwareProfile

__all__ = ["acceleration", "detect_hardware", "disk_free_bytes", "forget_acceleration", "macos_major", "memory_bytes"]


def disk_free_bytes(path: Path) -> int:
    """Free bytes of the volume that holds ``path`` (or its nearest existing parent)."""
    probe = path
    while not probe.exists() and probe != probe.parent:
        probe = probe.parent
    return shutil.disk_usage(probe).free


def macos_major() -> int:
    """Major version of macOS (``platform.mac_ver``); 0 elsewhere or when it cannot be read."""
    if platform.system() != "Darwin":
        return 0
    try:
        return int(platform.mac_ver()[0].split(".")[0])
    except (ValueError, IndexError):
        return 0


# Probing the card starts llama-server once; the answer only changes when a driver or a component is installed.
ACCEL_TTL_S: Final = 300.0
_accel_cache: tuple[float, Acceleration] | None = None


def acceleration() -> Acceleration:
    """The Windows/Linux acceleration level (``sauri_engine_common.accel``), cached for ``ACCEL_TTL_S``."""
    global _accel_cache
    now = time.monotonic()
    if _accel_cache is None or now - _accel_cache[0] > ACCEL_TTL_S:
        binary = os.getenv("SAURI_LLAMA_SERVER")
        _accel_cache = (now, detect_acceleration(Path(binary) if binary else None))
    return _accel_cache[1]


def forget_acceleration() -> None:
    """Probe the card again on the next call: an accelerator was just installed or replaced."""
    global _accel_cache
    _accel_cache = None


def detect_hardware(models_dir: Path) -> HardwareProfile:
    arch, system = platform.machine(), platform.system()
    accel = acceleration() if system in ("Windows", "Linux") else None
    return HardwareProfile(
        arch=arch,
        memory_gib=round(memory_bytes() / GIB, 2),
        cores=os.cpu_count() or 1,
        # Metal acceleration is available on Apple silicon Macs only.
        metal=system == "Darwin" and arch == "arm64",
        disk_free_bytes=disk_free_bytes(models_dir),
        system=system,
        macos_major=macos_major(),
        accel=accel.level.value if accel else "",
        vram_gib=round(accel.vram_bytes / GIB, 2) if accel else 0.0,
        cuda_capable=accel is not None and (accel.level is Level.CUDA or accel.reason == "cuda_component_missing"),
    )
