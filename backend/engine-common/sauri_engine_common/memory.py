"""Physical memory of this computer and the low-memory mode it implies (read-only, no network).

A Mac with less than 16 GiB (the 8 GB models) cannot keep the summary model loaded next to the browser, the
meeting app and the other engines without swapping, so the engines there free their models as soon as they are
done. ``SAURI_LOW_MEMORY`` (``1``/``0``) forces the mode either way; without it the mode follows the memory.
"""

from __future__ import annotations

import os
import platform
import subprocess
from typing import Final

SYSCTL: Final = "/usr/sbin/sysctl"
GIB: Final = 1024**3
# Below this much memory the low-memory mode applies; 16 GiB and up keep the normal behavior (the 9B needs 16).
LOW_MEMORY_BELOW_GIB: Final = 16
# A PC sold with 16 GB reports a little less (firmware and integrated graphics keep some, down to about 15.3 GiB):
# within this much of a figure, the memory counts as that figure. A Mac reports its exact size and keeps no margin,
# so its answers stay as they were. desktop/src/main/hardware.ts uses the same rule and value.
MEMORY_TOLERANCE_GIB: Final = 0.75
_SYSCTL_TIMEOUT_S: Final = 2.0


def _windows_memory_bytes() -> int:
    """``GlobalMemoryStatusEx``'s total physical memory; 0 when it cannot be read."""
    import ctypes
    from ctypes import wintypes

    class MemoryStatusEx(ctypes.Structure):
        _fields_ = [
            ("dwLength", wintypes.DWORD),
            ("dwMemoryLoad", wintypes.DWORD),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    status = MemoryStatusEx()
    status.dwLength = ctypes.sizeof(MemoryStatusEx)
    try:
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):  # type: ignore[attr-defined]
            return 0
    except (OSError, AttributeError):
        return 0
    return int(status.ullTotalPhys)


def meets_memory(memory_gib: float, needed_gib: float, system: str | None = None) -> bool:
    """Whether this much memory counts as at least ``needed_gib`` on ``system`` (default: this one)."""
    margin = 0.0 if (system or platform.system()) == "Darwin" else MEMORY_TOLERANCE_GIB
    return memory_gib + margin >= needed_gib


def memory_bytes() -> int:
    """Total physical memory: ``sysctl hw.memsize`` on macOS, ``GlobalMemoryStatusEx`` on Windows, ``sysconf``
    elsewhere; 0 when unknown."""
    if platform.system() == "Windows":
        return _windows_memory_bytes()
    if platform.system() == "Darwin":
        try:
            result = subprocess.run(
                [SYSCTL, "-n", "hw.memsize"], capture_output=True, text=True, timeout=_SYSCTL_TIMEOUT_S, check=True
            )
            return int(result.stdout.strip())
        except (OSError, subprocess.SubprocessError, ValueError):
            return 0
    try:
        return int(os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE"))
    except (ValueError, OSError, AttributeError):
        return 0


def is_low_memory(memory_gib: float, system: str | None = None) -> bool:
    """True for a known memory below 16 GiB on ``system`` (default: this one); an unknown memory (0) keeps the normal
    behavior."""
    return memory_gib > 0 and not meets_memory(memory_gib, LOW_MEMORY_BELOW_GIB, system)


def low_memory_mode() -> bool:
    """Whether this computer runs in low-memory mode: ``SAURI_LOW_MEMORY`` when set, else its memory."""
    forced = os.getenv("SAURI_LOW_MEMORY", "").strip().lower()
    if forced in ("1", "true", "on"):
        return True
    if forced in ("0", "false", "off"):
        return False
    return is_low_memory(memory_bytes() / GIB)
