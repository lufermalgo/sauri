"""The acceleration level follows the driver and what llama.cpp can load (Windows/Linux spec, Requirement 3)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from hypothesis import given
from hypothesis import strategies as st
from sauri_engine_common import accel
from sauri_engine_common.accel import Device, Gpu, Level

GIB = 1024**3

LIST_DEVICES = """\
load_backend: loaded CUDA backend from ggml-cuda.dll
load_backend: loaded Vulkan backend from ggml-vulkan.dll
Available devices:
  CUDA0: NVIDIA GeForce RTX 3060 (12287 MiB, 11234 MiB free)
  Vulkan0: NVIDIA GeForce RTX 3060 (12032 MiB, 11000 MiB free)
  Vulkan1: Intel(R) UHD Graphics 770 (8000 MiB, 8000 MiB free)
"""


def nvidia(cuda: tuple[int, int] | None = (12, 7), capability: tuple[int, int] | None = (8, 6)) -> Gpu:
    return Gpu("nvidia", "NVIDIA GeForce RTX 3060", 12 * GIB, "566.36", cuda, capability)


CUDA0 = Device("CUDA", "NVIDIA GeForce RTX 3060", 12287 * accel.MIB)
VULKAN_AMD = Device("Vulkan", "AMD Radeon RX 6600", 8176 * accel.MIB)


def test_list_devices_output_is_parsed_line_by_line() -> None:
    devices = accel.parse_devices(LIST_DEVICES)
    assert [(d.backend, d.name, d.memory_bytes // accel.MIB) for d in devices] == [
        ("CUDA", "NVIDIA GeForce RTX 3060", 12287),
        ("Vulkan", "NVIDIA GeForce RTX 3060", 12032),
        ("Vulkan", "Intel(R) UHD Graphics 770", 8000),
    ]


def test_nvidia_with_a_current_driver_and_the_cuda_backend_is_cuda() -> None:
    result = accel.decide([nvidia()], [CUDA0])
    assert (result.level, result.vram_bytes, result.reason) == (Level.CUDA, CUDA0.memory_bytes, None)


def test_an_old_nvidia_driver_falls_back_to_vulkan_and_says_why() -> None:
    vulkan = Device("Vulkan", "NVIDIA GeForce RTX 3060", 12032 * accel.MIB)
    result = accel.decide([nvidia(cuda=(11, 8))], [CUDA0, vulkan])
    assert (result.level, result.reason) == (Level.VULKAN, "nvidia_driver_old")


def test_a_card_too_old_for_the_cuda_build_falls_back() -> None:
    result = accel.decide([nvidia(capability=(5, 2))], [CUDA0])
    assert (result.level, result.reason) == (Level.CPU, "nvidia_too_old")


def test_nvidia_without_the_cuda_backend_installed_uses_vulkan_until_it_is() -> None:
    result = accel.decide([nvidia()], [Device("Vulkan", "NVIDIA GeForce RTX 3060", 12032 * accel.MIB)])
    assert (result.level, result.reason) == (Level.VULKAN, "cuda_component_missing")


def test_amd_or_intel_with_vulkan_is_vulkan_with_its_name_and_memory() -> None:
    result = accel.decide([], [VULKAN_AMD])
    assert result.level is Level.VULKAN
    assert result.gpus == (Gpu("amd", "AMD Radeon RX 6600", VULKAN_AMD.memory_bytes),)


def test_nothing_usable_is_cpu_only() -> None:
    assert accel.decide([], []).level is Level.CPU


gpus = st.builds(
    Gpu,
    vendor=st.just("nvidia"),
    name=st.just("NVIDIA card"),
    vram_bytes=st.integers(0, 48 * GIB),
    driver=st.none(),
    cuda_driver=st.none() | st.tuples(st.integers(9, 13), st.integers(0, 9)),
    compute_capability=st.none() | st.tuples(st.integers(3, 12), st.integers(0, 9)),
)
devices = st.builds(
    Device,
    backend=st.sampled_from(["CUDA", "Vulkan", "MTL", "BLAS"]),
    name=st.sampled_from(["NVIDIA card", "AMD Radeon", "Intel Arc"]),
    memory_bytes=st.integers(0, 48 * GIB),
)


@given(nvidia_list=st.lists(gpus, max_size=2), device_list=st.lists(devices, max_size=4))
def test_property_8_the_level_never_claims_more_than_what_loads(nvidia_list: list[Gpu],
                                                               device_list: list[Device]) -> None:
    result = accel.decide(nvidia_list, device_list)
    backends = {device.backend for device in device_list}
    able = any(
        g.cuda_driver is not None and g.cuda_driver >= (12, 0)
        and g.compute_capability is not None and g.compute_capability >= (6, 1) for g in nvidia_list
    )
    if result.level is Level.CUDA:
        assert able and "CUDA" in backends
    elif result.level is Level.VULKAN:
        assert "Vulkan" in backends and not (able and "CUDA" in backends)
    else:
        assert result.level is Level.CPU
        assert "Vulkan" not in backends and not (able and "CUDA" in backends)
        assert result.vram_bytes == 0


def test_no_binary_means_no_devices(tmp_path: Path) -> None:
    assert accel.list_devices(None) == ()
    assert accel.list_devices(tmp_path / "missing") == ()


def test_a_failing_probe_means_no_devices(tmp_path: Path) -> None:
    binary = tmp_path / "llama-server"
    binary.write_text("")

    def boom(_: object) -> str:
        raise OSError("cannot start")

    assert accel.list_devices(binary, run=boom) == ()


def test_without_nvml_there_are_no_nvidia_cards() -> None:
    assert accel.nvidia_gpus(load=lambda: None) == ()


def test_the_cli_prints_one_json_object(capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(accel, "detect", lambda _: accel.Acceleration(Level.CPU, (), 0, None))
    assert accel.main(["--json"]) == 0
    assert json.loads(capsys.readouterr().out) == {"level": "cpu", "gpus": [], "vram_bytes": 0, "reason": None}


def test_the_device_probe_runs_llama_server_where_it_loads_the_cuda_component(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sauri_engine_common import portable

    root = tmp_path / "cuda"
    (root / "llama").mkdir(parents=True)
    (root / "llama" / portable.GGML_CUDA_LIBRARY).write_bytes(b"stand-in")
    monkeypatch.setenv(portable.GGML_CUDA_DIR_ENV, str(root))
    calls: list[dict[str, Any]] = []

    def run(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(kwargs)
        listed = "CUDA0: NVIDIA GeForce RTX 4070 (12281 MiB, 11000 MiB free)\n"
        return subprocess.CompletedProcess(command, 0, listed, "")

    monkeypatch.setattr(accel.subprocess, "run", run)
    binary = tmp_path / "llama-server.exe"
    binary.write_bytes(b"")
    devices = accel.list_devices(binary)
    assert [device.backend for device in devices] == ["CUDA"]
    assert calls[0]["cwd"] == str(root / "llama")
