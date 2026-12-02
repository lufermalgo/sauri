"""Compare the ONNX speaker engine with Senko on Core ML, on a Mac, over local recordings.

Nothing leaves the machine: recordings are converted into a temporary folder that is deleted at the end, and the
report holds only the labels you pass and numbers. Run it with Python that can import both `senko` (the Mac runtime's
`components/diar`) and `onnxruntime`:

    PYTHONPATH=<runtime>/components/diar:<dir with onnxruntime> <runtime>/python/bin/python3 \
        backend/diar-engine/tools/parity.py --models <dir with the .onnx files> --runs 3 B=~/work/b.m4a F=...
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from onnx_diarizer import OnnxDiarizer  # noqa: E402
from onnx_diarizer.features import fbank  # noqa: E402
from onnx_diarizer.pipeline import read_wav  # noqa: E402

MERGE_COSINE = 0.78  # native_main.SPEAKER_MERGE_COSINE
GRID_S = 0.01


def _to_wav(source: Path, target: Path, ffmpeg: str) -> None:
    subprocess.run([ffmpeg, "-v", "error", "-y", "-i", str(source), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
                    str(target)], check=True)


def _senko() -> object:
    from senko import Diarizer

    pipeline = Diarizer(device="coreml", vad="pyannote", clustering="cpu", warmup=True, quiet=True,
                        mer_cos=MERGE_COSINE)
    vad = pipeline.vad_processor_pyannote_coreml
    vad.lib.vad_set_min_duration_on(vad.processor, 0.0)
    vad.lib.vad_set_min_duration_off(vad.processor, 0.0)
    return pipeline


def _cosines(left: np.ndarray, right: np.ndarray) -> dict[str, float]:
    left = left / np.linalg.norm(left, axis=1, keepdims=True)
    right = right / np.linalg.norm(right, axis=1, keepdims=True)
    values = np.sum(left * right, axis=1)
    return {"n": int(values.size), "min": float(values.min()), "p01": float(np.percentile(values, 1)),
            "mean": float(values.mean())}


def _raster(segments: list[tuple[float, float]], length_s: float) -> np.ndarray:
    grid = np.zeros(int(length_s / GRID_S) + 1, dtype=bool)
    for start, end in segments:
        grid[int(start / GRID_S):int(end / GRID_S)] = True
    return grid


def _speaker_count(result: dict | None) -> int:
    # The engine reports speakers from raw segments (native_main._run_diarization).
    return 0 if result is None else len({segment["speaker"] for segment in result["raw_segments"]})


def compare(label: str, wav: Path, senko: object, onnx: OnnxDiarizer, runs: int) -> dict:
    samples = read_wav(wav)
    length_s = samples.shape[0] / 16000

    mac_vad = senko._perform_vad(str(wav))
    onnx_vad = onnx.vad(samples)
    mac_grid, onnx_grid = _raster(mac_vad, length_s), _raster(onnx_vad, length_s)
    union = np.logical_or(mac_grid, onnx_grid).sum()

    # Embeddings on identical subsegments (Mac VAD), so only the features and the model differ.
    subsegments = senko._generate_subsegments(mac_vad, True)
    flat, frames, offsets, dim = senko._extract_fbank_features(str(wav), subsegments)
    offsets = [int(offset) for offset in offsets]
    mac_embeddings = senko._generate_embeddings_coreml(flat, frames, offsets, dim)
    cpp_features = [flat[offset:offset + int(count) * dim].reshape(int(count), dim)
                    for count, offset in zip(frames, offsets, strict=True)]
    model_only = onnx.embed_features(cpp_features)
    numpy_features = fbank(samples, [(float(a), float(b)) for a, b in np.asarray(subsegments, dtype=np.float32)])
    end_to_end = onnx.embed_features(numpy_features)
    feature_diff = max(float(np.abs(a - b).max()) for a, b in zip(cpp_features, numpy_features, strict=True))

    mac_counts, onnx_counts, mac_s, onnx_s = [], [], [], []
    for _ in range(runs):
        started = time.monotonic()
        mac_counts.append(_speaker_count(senko.diarize(wav_path=str(wav), accurate=True, generate_colors=False)))
        mac_s.append(time.monotonic() - started)
        started = time.monotonic()
        onnx_counts.append(_speaker_count(onnx.diarize(str(wav), accurate=True)))
        onnx_s.append(time.monotonic() - started)
    mac_mode = Counter(mac_counts).most_common(1)[0][0]
    onnx_mode = Counter(onnx_counts).most_common(1)[0][0]
    return {
        "label": label,
        "minutes": round(length_s / 60, 1),
        "vad": {"mac_segments": len(mac_vad), "onnx_segments": len(onnx_vad),
                "speech_iou": float(np.logical_and(mac_grid, onnx_grid).sum() / union) if union else 1.0},
        "fbank_max_abs_diff": feature_diff,
        "cosine_model_only": _cosines(mac_embeddings, model_only),
        "cosine_end_to_end": _cosines(mac_embeddings, end_to_end),
        "speakers": {"mac": mac_counts, "onnx": onnx_counts, "same_mode": mac_mode == onnx_mode},
        "seconds": {"mac": [round(s, 1) for s in mac_s], "onnx": [round(s, 1) for s in onnx_s]},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Compare the ONNX speaker engine with Senko on Core ML.")
    parser.add_argument("recordings", nargs="+", help="LABEL=PATH (the label is all the report shows)")
    parser.add_argument("--models", type=Path, required=True)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()

    senko = _senko()
    onnx = OnnxDiarizer(mer_cos=MERGE_COSINE, models_dir=args.models, min_duration_on=0.0, min_duration_off=0.0)
    report = []
    with tempfile.TemporaryDirectory(prefix="sauri-parity-") as temporary:
        for index, item in enumerate(args.recordings):
            label, _, path = item.partition("=")
            wav = Path(temporary) / f"{index}.wav"
            _to_wav(Path(path).expanduser(), wav, args.ffmpeg)
            row = compare(label, wav, senko, onnx, args.runs)
            print(json.dumps(row), file=sys.stderr, flush=True)
            report.append(row)
            wav.unlink()
    passed = all(row["cosine_end_to_end"]["min"] >= 0.999 and row["speakers"]["same_mode"] for row in report)
    print(json.dumps({"passed": passed, "recordings": report}, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
