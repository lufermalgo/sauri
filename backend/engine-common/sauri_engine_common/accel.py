"""Which graphics card the engines can use, and how (Windows/Linux spec, Requirement 3; design D9).

One answer for the host service (model recommendation) and for the desktop app's first-run check, which runs
``python -m sauri_engine_common.accel --json``. Read-only and offline:

- NVIDIA: NVML, loaded from the driver (``nvml.dll`` / ``libnvidia-ml.so.1``), never ``nvidia-smi`` on PATH.
- What actually loads: ``llama-server --list-devices`` of the bundled llama.cpp, whose backends (CUDA, Vulkan, CPU)
  are separate libraries chosen at start (``GGML_BACKEND_DL``).
- macOS on Apple silicon: Metal, as before; nothing is probed.

Level: CUDA when an NVIDIA card has a driver for CUDA 12 (or newer), compute capability 6.1 or newer, and the CUDA
backend loads; else Vulkan when a Vulkan device loads; else CPU only.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import platform
import re
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any, Final, Literal

from sauri_engine_common.portable import ggml_backend_launch

MIB: Final = 1024 * 1024
CUDA_MIN_DRIVER: Final = (12, 0)
CUDA_MIN_COMPUTE: Final = (6, 1)
PROBE_TIMEOUT_S: Final = 20.0

Vendor = Literal["nvidia", "amd", "intel", "apple", "other"]


class Level(StrEnum):
    CUDA = "cuda"
    VULKAN = "vulkan"
    METAL = "metal"
    CPU = "cpu"


@dataclass(frozen=True)
class Gpu:
    vendor: Vendor
    name: str
    vram_bytes: int
    driver: str | None = None
    cuda_driver: tuple[int, int] | None = None
    compute_capability: tuple[int, int] | None = None


@dataclass(frozen=True)
class Device:
    """One line of ``llama-server --list-devices``: backend (``CUDA``, ``Vulkan``, ``MTL``…), name, memory."""

    backend: str
    name: str
    memory_bytes: int


@dataclass(frozen=True)
class Acceleration:
    level: Level
    gpus: tuple[Gpu, ...]
    vram_bytes: int
    reason: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {**asdict(self), "level": self.level.value}


def vendor_of(name: str) -> Vendor:
    lowered = name.lower()
    if "nvidia" in lowered or "geforce" in lowered or "quadro" in lowered or "rtx" in lowered:
        return "nvidia"
    if "amd" in lowered or "radeon" in lowered:
        return "amd"
    if "intel" in lowered:
        return "intel"
    if "apple" in lowered:
        return "apple"
    return "other"


# --- NVML ----------------------------------------------------------------------------------------------------


def _nvml_candidates() -> list[str]:
    if sys.platform == "win32":
        root = os.environ.get("SYSTEMROOT", r"C:\Windows")
        program_files = os.environ.get("PROGRAMW6432") or os.environ.get("PROGRAMFILES", r"C:\Program Files")
        return [
            os.path.join(root, "System32", "nvml.dll"),
            os.path.join(program_files, "NVIDIA Corporation", "NVSMI", "nvml.dll"),
        ]
    return ["libnvidia-ml.so.1", "libnvidia-ml.so"]


def _load_nvml() -> Any | None:
    if sys.platform == "darwin":
        return None
    for candidate in _nvml_candidates():
        try:
            return ctypes.CDLL(candidate)
        except OSError:
            continue
    return None


class _Memory(ctypes.Structure):
    _fields_ = [("total", ctypes.c_ulonglong), ("free", ctypes.c_ulonglong), ("used", ctypes.c_ulonglong)]


def nvidia_gpus(load: Callable[[], Any | None] = _load_nvml) -> tuple[Gpu, ...]:
    """NVIDIA cards as the driver reports them; empty without a driver or on any NVML error."""
    nvml = load()
    if nvml is None:
        return ()
    if nvml.nvmlInit_v2() != 0:
        return ()
    try:
        text = ctypes.create_string_buffer(96)
        driver = text.value.decode() if nvml.nvmlSystemGetDriverVersion(text, 96) == 0 else None
        version = ctypes.c_int()
        cuda = None
        if nvml.nvmlSystemGetCudaDriverVersion_v2(ctypes.byref(version)) == 0:
            cuda = (version.value // 1000, (version.value % 1000) // 10)
        count = ctypes.c_uint()
        if nvml.nvmlDeviceGetCount_v2(ctypes.byref(count)) != 0:
            return ()
        gpus: list[Gpu] = []
        for index in range(count.value):
            handle = ctypes.c_void_p()
            if nvml.nvmlDeviceGetHandleByIndex_v2(index, ctypes.byref(handle)) != 0:
                continue
            name = ctypes.create_string_buffer(96)
            nvml.nvmlDeviceGetName(handle, name, 96)
            memory = _Memory()
            total = memory.total if nvml.nvmlDeviceGetMemoryInfo(handle, ctypes.byref(memory)) == 0 else 0
            major, minor = ctypes.c_int(), ctypes.c_int()
            capability = None
            if nvml.nvmlDeviceGetCudaComputeCapability(handle, ctypes.byref(major), ctypes.byref(minor)) == 0:
                capability = (major.value, minor.value)
            gpus.append(Gpu("nvidia", name.value.decode(errors="replace"), int(total), driver, cuda, capability))
        return tuple(gpus)
    finally:
        nvml.nvmlShutdown()


# --- llama.cpp devices ---------------------------------------------------------------------------------------

_DEVICE = re.compile(r"^\s*([A-Za-z]+)(\d+): (.+?) \((\d+) MiB")


def parse_devices(text: str) -> tuple[Device, ...]:
    devices = []
    for line in text.splitlines():
        match = _DEVICE.match(line)
        if match:
            devices.append(Device(match.group(1), match.group(3).strip(), int(match.group(4)) * MIB))
    return tuple(devices)


def list_devices(llama_server: Path | None, run: Callable[[Sequence[str]], str] | None = None) -> tuple[Device, ...]:
    """The devices the bundled llama.cpp can load; empty when there is no binary or it fails."""
    if llama_server is None or not llama_server.is_file():
        return ()
    run = run or _run
    try:
        return parse_devices(run([str(llama_server), "--list-devices"]))
    except (OSError, subprocess.SubprocessError):
        return ()


def _run(command: Sequence[str]) -> str:
    flags = 0
    if sys.platform == "win32":
        flags = subprocess.CREATE_NO_WINDOW
    done = subprocess.run(
        list(command), capture_output=True, text=True, timeout=PROBE_TIMEOUT_S, check=False, creationflags=flags,
        **ggml_backend_launch("llama"),  # with the CUDA component installed, its devices are listed too
    )
    output: str = done.stdout + done.stderr
    return output


# --- decision ------------------------------------------------------------------------------------------------


def decide(nvidia: Sequence[Gpu], devices: Sequence[Device]) -> Acceleration:
    """Pure: the level from what NVML and llama.cpp reported (Property 8)."""
    cuda_devices = [device for device in devices if device.backend.upper() == "CUDA"]
    vulkan_devices = [device for device in devices if device.backend.lower() == "vulkan"]
    others = tuple(
        Gpu(vendor_of(device.name), device.name, device.memory_bytes) for device in vulkan_devices
        if vendor_of(device.name) != "nvidia" or not nvidia
    )
    gpus = (*nvidia, *others)
    reason: str | None = None
    able = [
        gpu for gpu in nvidia
        if gpu.cuda_driver is not None and gpu.cuda_driver >= CUDA_MIN_DRIVER
        and gpu.compute_capability is not None and gpu.compute_capability >= CUDA_MIN_COMPUTE
    ]
    if nvidia and not able:
        reason = "nvidia_driver_old" if any(
            gpu.cuda_driver is None or gpu.cuda_driver < CUDA_MIN_DRIVER for gpu in nvidia
        ) else "nvidia_too_old"
    if able and cuda_devices:
        return Acceleration(Level.CUDA, gpus, max(device.memory_bytes for device in cuda_devices))
    if able:
        reason = "cuda_component_missing"
    if vulkan_devices:
        return Acceleration(Level.VULKAN, gpus, max(device.memory_bytes for device in vulkan_devices), reason)
    return Acceleration(Level.CPU, gpus, 0, reason)


def detect(llama_server: Path | None = None) -> Acceleration:
    if platform.system() == "Darwin":
        level = Level.METAL if platform.machine() == "arm64" else Level.CPU
        return Acceleration(level, (), 0)
    return decide(nvidia_gpus(), list_devices(llama_server))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Report the acceleration level as JSON.")
    parser.add_argument("--json", action="store_true", required=True)
    parser.add_argument("--llama-server", type=Path, default=os.environ.get("SAURI_LLAMA_SERVER"))
    args = parser.parse_args(argv)
    print(json.dumps(detect(args.llama_server).as_dict()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
