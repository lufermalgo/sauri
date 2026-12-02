"""The ONNX speaker engine (onnx_diarizer) reproduces Senko's Core ML pipeline step by step.

The pure steps need only numpy; the end-to-end test also needs onnxruntime, the exported models
(``SAURI_DIAR_ONNX_MODELS``) and ffmpeg, which the diar-onnx workflow installs.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
pytest.importorskip("yaml")

from onnx_diarizer.features import fbank  # noqa: E402  (after the optional-dependency guard)
from onnx_diarizer.pipeline import (  # noqa: E402
    EMBEDDING_FRAMES,
    ModelIntegrityError,
    _merge_segments,
    _verified_model,
    fixed_length,
    generate_subsegments,
    merge_vad_segments,
    speech_frames_to_segments,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _chirp() -> np.ndarray:
    # The signal behind senko-fbank-chirp.npz, whose features came from Senko's C++ extractor on macOS.
    t = np.arange(16000 * 3) / 16000
    signal = 0.4 * np.sin(2 * np.pi * (200 * t + 300 * t * t)) + 0.2 * np.sin(2 * np.pi * 1234 * t) * np.sin(
        2 * np.pi * 3 * t)
    return np.round(signal * 20000).astype(np.int16)


def test_features_match_senko_cpp_extractor() -> None:
    golden = np.load(FIXTURES / "senko-fbank-chirp.npz")
    subsegments = [(float(a), float(b)) for a, b in golden["subsegments"]]
    features = fbank(_chirp(), subsegments)
    for index, frames in enumerate(golden["frames"]):
        expected = golden[f"f{index}"]
        assert features[index].shape == (frames, 80)
        # float32 FFT rounding only; a one-sample shift of the window moves values by more than 0.3.
        assert np.abs(features[index] - expected).max() < 1e-2


def test_features_saturate_a_negative_start_to_the_first_sample() -> None:
    samples = _chirp()
    # A voice segment shorter than a subsegment makes Senko ask for a negative start.
    shifted = fbank(samples, [(-0.25, 1.2)])[0]
    from_zero = fbank(samples, [(0.0, 1.45)])[0]
    assert shifted.shape == from_zero.shape
    assert np.allclose(shifted, from_zero)


def test_speech_frames_become_segments_per_chunk() -> None:
    speech = np.array([False, True, True, False, True])
    assert speech_frames_to_segments(speech, 10.0) == [
        (10.0 + 0.016875, 10.0 + 3 * 0.016875),
        (10.0 + 4 * 0.016875, 10.0 + 5 * 0.016875),
    ]


def test_vad_merge_with_zero_minimums_keeps_chunk_borders_apart() -> None:
    segments = [(10.5, 12.0), (9.0, 9.939375), (10.0, 10.4)]
    assert merge_vad_segments(segments, 0.0, 0.0) == [(9.0, 9.939375), (10.0, 10.4), (10.5, 12.0)]
    assert merge_vad_segments(segments, 1.0, 0.2) == [(9.0, 12.0)]
    assert merge_vad_segments(segments, 1.0, 0.0) == [(10.5, 12.0)]


def test_subsegments_follow_senko_accurate_mode() -> None:
    subsegments = generate_subsegments([(0.0, 3.0), (5.0, 5.5)], accurate=True)
    shift = 1.45 / 3
    assert subsegments[0] == (0.0, 1.45)
    assert subsegments[1] == pytest.approx((shift, shift + 1.45))
    assert subsegments[-1] == pytest.approx((5.5 - 1.45, 5.5))
    assert all(end > start for start, end in subsegments)


def test_embedding_input_is_padded_like_the_core_ml_model() -> None:
    short = np.ones((148, 80), dtype=np.float32)
    padded = fixed_length(short)
    assert padded.shape == (EMBEDDING_FRAMES, 80)
    assert padded[:148].all() and not padded[148:].any()
    long = np.arange(160 * 80, dtype=np.float32).reshape(160, 80)
    assert np.array_equal(fixed_length(long), long[5:155])


def test_short_turns_are_dropped_and_neighbours_joined() -> None:
    segments = [
        {"speaker": "A", "start": 0.0, "end": 3.0},
        {"speaker": "B", "start": 3.0, "end": 3.5},
        {"speaker": "A", "start": 3.5, "end": 6.0},
    ]
    assert _merge_segments(segments) == [{"speaker": "A", "start": 0.0, "end": 6.0}]
    assert segments[1]["speaker"] == "B"  # the raw segments are not mutated


def test_a_model_that_does_not_match_its_pin_is_refused(tmp_path: Path) -> None:
    (tmp_path / "model.onnx").write_bytes(b"not the pinned model")
    with pytest.raises(ModelIntegrityError):
        _verified_model(tmp_path, {"file": "model.onnx", "sha256": "0" * 64})
    with pytest.raises(ModelIntegrityError):
        _verified_model(tmp_path, {"file": "missing.onnx", "sha256": "0" * 64})


@pytest.mark.skipif(not os.environ.get("SAURI_DIAR_ONNX_MODELS") or shutil.which("ffmpeg") is None,
                    reason="needs the exported ONNX models and ffmpeg")
def test_synthetic_two_voice_dialogue_has_two_speakers(tmp_path: Path) -> None:
    pytest.importorskip("onnxruntime")
    from onnx_diarizer import OnnxDiarizer

    wav = tmp_path / "dialogue.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(FIXTURES / "two-voices-es.opus"), "-ac", "1", "-ar", "16000",
                    "-c:a", "pcm_s16le", str(wav)], check=True)
    diarizer = OnnxDiarizer(mer_cos=0.78, min_duration_on=0.0, min_duration_off=0.0, warmup=False)
    result = diarizer.diarize(str(wav), accurate=True)
    assert result is not None
    assert len({segment["speaker"] for segment in result["raw_segments"]}) == 2
    starts = [segment["start"] for segment in result["raw_segments"]]
    assert starts == sorted(starts)
