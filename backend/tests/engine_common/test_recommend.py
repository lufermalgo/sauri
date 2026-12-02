"""Recommendation: determinism, monotonicity (Property 9) and the documented decision table."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from hypothesis import given
from hypothesis import strategies as st
from sauri_engine_common.recommend import Catalog, HardwareProfile, companions, load_catalog, recommend, setup_plan

CATALOG = load_catalog()
RANK = {model.id: model.rank for model in CATALOG.models}
MIN_RAM = {model.id: model.min_ram_gib for model in CATALOG.models}


def hardware(memory_gib: float, arch: str = "arm64", macos_major: int = 26) -> HardwareProfile:
    return HardwareProfile(
        arch=arch, memory_gib=memory_gib, cores=8, metal=arch == "arm64", system="Darwin", macos_major=macos_major,
    )


def ids(profile: HardwareProfile) -> dict[str, str | None]:
    return {process: rec.model_id for process, rec in recommend(profile, CATALOG).items()}


def test_8_gib_apple_silicon() -> None:
    result = recommend(hardware(8), CATALOG)
    assert ids(hardware(8)) == {
        "transcription": "parakeet-tdt-0.6b-v3-ultra-coreml",
        "summary": "qwen3.5-4b-q4_k_m",
        "diarization": "senko-coreml",
    }
    assert result["transcription"].reason_key == "fits" and result["transcription"].status == "measured"
    summary = result["summary"]
    assert summary.reason_key == "reduced" and summary.status == "proposal"
    assert summary.reason_params["better_id"] == "qwen3.5-9b-q4_k_m" and summary.reason_params["limited_by"] == "memory"
    assert set(summary.warnings) == {
        "unmeasured_proposal", "lower_quality_expected", "suggest_external_provider", "low_memory_slow",
    }


def test_below_16_gib_every_process_warns_that_processing_is_slower() -> None:
    for memory in (4, 8, 15.9):
        for recommendation in recommend(hardware(memory), CATALOG).values():
            assert "low_memory_slow" in recommendation.warnings
    for memory in (0, 16, 24):
        for recommendation in recommend(hardware(memory), CATALOG).values():
            assert "low_memory_slow" not in recommendation.warnings


def test_an_older_macos_gets_whisper_and_is_not_told_it_is_reduced() -> None:
    result = recommend(hardware(16, macos_major=13), CATALOG)["transcription"]
    assert result.model_id == "whisper-large-v3-turbo-q5_0" and result.reason_key == "fits"
    assert "lower_quality_expected" not in result.warnings
    assert recommend(hardware(16, macos_major=0), CATALOG)["transcription"].model_id == "whisper-large-v3-turbo-q5_0"


def test_the_engine_a_model_needs_is_never_recommended_on_its_own() -> None:
    assert "fluidaudio-cli" not in {rec.model_id for rec in recommend(hardware(16), CATALOG).values()}


def test_16_and_24_gib_apple_silicon() -> None:
    for memory in (16, 24):
        result = recommend(hardware(memory), CATALOG)
        assert ids(hardware(memory))["summary"] == "qwen3.5-9b-q4_k_m"
        assert result["summary"].reason_key == "fits" and result["summary"].warnings == ()
        assert result["summary"].reason_params == {"memory_gib": memory, "min_ram_gib": 16}
    assert ids(hardware(16)) == ids(hardware(24))


def test_below_8_gib_there_is_no_local_summary_model() -> None:
    summary = recommend(hardware(4), CATALOG)["summary"]
    assert summary.model_id is None and summary.status is None and summary.reason_key == "no_local_model"
    assert summary.reason_params["needs"] == "memory" and "suggest_external_provider" in summary.warnings
    assert ids(hardware(4))["transcription"] == "whisper-small-q5_1"


def test_without_metal_transcription_falls_back_and_diarization_has_no_model() -> None:
    result = recommend(hardware(16, arch="x86_64"), CATALOG)
    assert result["transcription"].model_id == "whisper-small-q5_1"
    assert "no_metal_slow" in result["transcription"].warnings
    assert result["transcription"].reason_params["limited_by"] == "metal"
    assert result["diarization"].model_id is None and result["diarization"].reason_params["needs"] == "metal"


def test_the_auxiliary_vad_is_never_recommended() -> None:
    for memory in (2, 8, 64):
        assert "silero-vad-v6.2.0" not in ids(hardware(memory)).values()


def test_the_result_is_serializable_and_deterministic() -> None:
    first = {k: v.as_dict() for k, v in recommend(hardware(8), CATALOG).items()}
    assert first == {k: v.as_dict() for k, v in recommend(hardware(8), CATALOG).items()}
    assert first["summary"]["reason_params"]["memory_gib"] == 8


memory_values = st.floats(min_value=0, max_value=512, allow_nan=False)
archs = st.sampled_from(["arm64", "x86_64"])


@given(low=memory_values, high=memory_values, arch=archs)
def test_more_memory_never_lowers_the_recommended_level(low: float, high: float, arch: str) -> None:
    """Property 9: monotone with memory, and never a model whose minimum exceeds the memory."""
    low, high = min(low, high), max(low, high)
    before, after = recommend(hardware(low, arch), CATALOG), recommend(hardware(high, arch), CATALOG)
    for process in before:
        old, new = before[process].model_id, after[process].model_id
        assert (RANK[new] if new else -1) >= (RANK[old] if old else -1)
        if new:
            assert MIN_RAM[new] <= high
        if old:
            assert MIN_RAM[old] <= low


def desktop_view(catalog: Catalog) -> Catalog:
    """The catalog as host-engine shows it in the desktop app: a component replaces the managed engine it names."""
    replaced = {model.replaces for model in catalog.models if model.kind == "component"}
    return Catalog(catalog.version, tuple(model for model in catalog.models if model.id not in replaced))


PARAKEET, WHISPER, VAD = "parakeet-tdt-0.6b-v3-ultra-coreml", "whisper-large-v3-turbo-q5_0", "silero-vad-v6.2.0"


def test_the_desktop_setup_plan_on_8_16_and_24_gib_macs() -> None:
    desktop = desktop_view(CATALOG)
    expected = {
        # One model per process: Parakeet comes alone (no Whisper, no voice detector, which only whisper.cpp uses).
        8: (PARAKEET, "qwen3.5-4b-q4_k_m", "diar-runtime"),
        16: (PARAKEET, "qwen3.5-9b-q4_k_m", "diar-runtime"),
        24: (PARAKEET, "qwen3.5-9b-q4_k_m", "diar-runtime"),
        64: (PARAKEET, "qwen3.5-9b-q4_k_m", "diar-runtime"),
    }
    for memory, plan in expected.items():
        recommendations = recommend(hardware(memory), desktop)
        assert recommendations["diarization"].model_id == "diar-runtime"
        assert setup_plan(recommendations, desktop) == plan
        # Deterministic: the same Mac always gets the same plan.
        assert setup_plan(recommend(hardware(memory), desktop), desktop) == plan


def test_the_plan_never_downloads_a_managed_engine_nor_a_second_transcription_model() -> None:
    plan = setup_plan(recommend(hardware(16), CATALOG), CATALOG)
    # Outside the desktop app the speaker engine and Parakeet's CLI are installed by their scripts, not downloaded.
    assert plan == (PARAKEET, "qwen3.5-9b-q4_k_m")
    assert WHISPER not in plan and VAD not in plan
    assert "senko-coreml" not in plan and "fluidaudio-cli" not in plan


def test_an_older_macos_plans_whisper_with_its_voice_detector_and_no_parakeet() -> None:
    desktop = desktop_view(CATALOG)
    plan = setup_plan(recommend(hardware(16, macos_major=13), desktop), desktop)
    assert plan == (WHISPER, VAD, "qwen3.5-9b-q4_k_m", "diar-runtime")


def test_a_process_without_a_local_model_is_left_out_of_the_plan() -> None:
    plan = setup_plan(recommend(hardware(4), CATALOG), CATALOG)
    assert plan == ("whisper-small-q5_1", VAD)


def test_companions_are_the_default_auxiliaries_of_the_model_engine() -> None:
    whisper, parakeet = CATALOG.get(WHISPER), CATALOG.get(PARAKEET)
    assert whisper is not None and parakeet is not None
    assert [entry.id for entry in companions(whisper, CATALOG)] == [VAD]
    assert companions(parakeet, CATALOG) == ()


# --- Windows and Linux (Windows/Linux spec, Requirement 4; design D12) ----------------------------------------

GOLDEN = Path(__file__).parent / "fixtures" / "mac_recommendations_0_2_5.json"


def test_property_9_every_mac_recommendation_is_what_0_2_5_gave() -> None:
    for case in json.loads(GOLDEN.read_text()):
        profile = HardwareProfile(
            arch=case["arch"], memory_gib=case["memory_gib"], cores=8, metal=case["arch"] == "arm64",
            disk_free_bytes=10**12, system="Darwin", macos_major=case["macos"],
        )
        recs = recommend(profile, CATALOG)
        assert {p: r.as_dict() for p, r in recs.items()} == case["recommend"], case
        assert list(setup_plan(recs, CATALOG)) == case["plan"], case


def pc(memory_gib: float, accel: str, vram_gib: float = 0.0, system: str = "Windows") -> HardwareProfile:
    return HardwareProfile(
        arch="AMD64" if system == "Windows" else "x86_64", memory_gib=memory_gib, cores=8, metal=False,
        disk_free_bytes=10**12, system=system, accel=accel, vram_gib=vram_gib,
    )


@pytest.mark.parametrize("system", ["Windows", "Linux"])
@pytest.mark.parametrize(
    ("accel", "vram", "summary"),
    [("cuda", 12, "qwen3.5-9b-q4_k_m"), ("cuda", 8, "qwen3.5-9b-q4_k_m"), ("vulkan", 6, "qwen3.5-4b-q4_k_m"),
     ("cpu", 0, "qwen3.5-4b-q4_k_m")],
)
def test_property_10_a_pc_gets_the_summary_model_its_card_holds(system: str, accel: str, vram: float,
                                                               summary: str) -> None:
    result = recommend(pc(32, accel, vram, system), CATALOG)
    assert result["summary"].model_id == summary
    gpu = accel in ("cuda", "vulkan")
    assert result["transcription"].model_id == ("whisper-large-v3-turbo-q5_0" if gpu else "whisper-small-q5_1")
    assert ("no_gpu_slow" in result["transcription"].warnings) is not gpu
    assert "no_metal_slow" not in result["transcription"].warnings
    if summary == "qwen3.5-4b-q4_k_m":
        assert result["summary"].reason_params["limited_by"] == ("gpu" if accel == "cpu" else "vram")
        assert "suggest_external_provider" in result["summary"].warnings


def test_a_pc_is_never_offered_core_ml_models_or_components() -> None:
    result = recommend(pc(64, "cuda", 24), CATALOG)
    assert result["transcription"].model_id == "whisper-large-v3-turbo-q5_0"
    assert result["transcription"].reason_key == "fits"  # Parakeet is not a "better" model here, it does not exist
    assert result["diarization"].model_id is None and "needs" not in result["diarization"].reason_params
    plan = setup_plan(result, CATALOG)
    assert not [m for m in plan if "coreml" in m or m == "diar-runtime"]


@given(
    memory=st.floats(min_value=0, max_value=256),
    vram=st.floats(min_value=0, max_value=96),
    accel=st.sampled_from(["cuda", "vulkan", "cpu"]),
    system=st.sampled_from(["Windows", "Linux"]),
)
def test_more_card_memory_never_gives_a_smaller_summary_model(memory: float, vram: float, accel: str,
                                                              system: str) -> None:
    low = recommend(pc(memory, accel, vram, system), CATALOG)["summary"].model_id
    high = recommend(pc(memory, accel, vram + 8, system), CATALOG)["summary"].model_id
    assert RANK.get(high or "", 0) >= RANK.get(low or "", 0)


@pytest.mark.parametrize("system", ["Windows", "Linux"])
@pytest.mark.parametrize(
    ("gib", "summary", "low"),
    [
        (7.7, "qwen3.5-4b-q4_k_m", True),  # sold as 8 GB
        (15.3, "qwen3.5-9b-q4_k_m", False),  # 16 GB with integrated graphics keeping some
        (15.6, "qwen3.5-9b-q4_k_m", False),  # 16 GB
        (15.2, "qwen3.5-4b-q4_k_m", True),  # below the margin
        (31.6, "qwen3.5-9b-q4_k_m", False),  # 32 GB
    ],
)
def test_a_pc_gets_the_models_of_the_memory_it_was_sold_with(system: str, gib: float, summary: str, low: bool) -> None:
    result = recommend(pc(gib, "cuda", 12, system), CATALOG)
    assert result["summary"].model_id == summary
    assert ("low_memory_slow" in result["summary"].warnings) is low
