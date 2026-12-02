"""Time the ONNX speaker engine on a synthetic recording stretched to a given length (Requirement 6.4).

The synthetic dialogue is repeated with a different gain per copy until it lasts ``--minutes``. Prints a JSON
report, appends it to ``$GITHUB_STEP_SUMMARY`` when set, and exits 1 when processing takes longer than
``--limit-seconds``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from onnx_diarizer import OnnxDiarizer  # noqa: E402
from onnx_diarizer.pipeline import read_wav  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("wav", type=Path, help="16 kHz mono 16-bit synthetic recording")
    parser.add_argument("--minutes", type=float, default=60.0)
    parser.add_argument("--limit-seconds", type=float, default=360.0)
    args = parser.parse_args()

    source = read_wav(args.wav)
    total = int(args.minutes * 60 * 16000)
    rng = np.random.default_rng(0)
    copies = total // source.shape[0] + 1
    samples = np.concatenate([(source * rng.uniform(0.7, 1.0)).astype(np.int16) for _ in range(copies)])[:total]

    started = time.monotonic()
    diarizer = OnnxDiarizer(mer_cos=0.78, min_duration_on=0.0, min_duration_off=0.0, warmup=True)
    load_s = time.monotonic() - started
    with tempfile.TemporaryDirectory(prefix="sauri-diar-bench-") as temporary:
        wav = Path(temporary) / "long.wav"
        with wave.open(str(wav), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(16000)
            handle.writeframes(samples.tobytes())
        started = time.monotonic()
        result = diarizer.diarize(str(wav), accurate=True)
        diarize_s = time.monotonic() - started

    report = {
        "audio_minutes": args.minutes,
        "cpu_count": os.cpu_count(),
        "load_and_warmup_s": round(load_s, 1),
        "diarize_s": round(diarize_s, 1),
        "limit_s": args.limit_seconds,
        "speakers": 0 if result is None else len({s["speaker"] for s in result["raw_segments"]}),
        "passed": diarize_s <= args.limit_seconds,
    }
    print(json.dumps(report, indent=2))
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(f"### Speaker engine (ONNX, CPU)\n\n```json\n{json.dumps(report, indent=2)}\n```\n")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
