"""Export Senko's two models to ONNX for the CPU speaker engine (build time only; needs torch).

Run from a throwaway environment, never from the app runtime:

    uv run --no-project -p 3.11 --with-requirements backend/diar-engine/tools/requirements-export.txt \
        --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match \
        python backend/diar-engine/tools/export_onnx.py --senko-src ~/work/senko --out /tmp/onnx

`--senko-src` is a checkout of narcotic-sh/senko at the commit pinned in requirements-native.txt. CAM++ is exported
from the same Core ML friendly variant (`CAMPPlusCoreML`) Senko converted to Core ML, so both share its StatsPool.
Constant folding stays off: folded weights depend on the CPU's float rounding, and the pinned hashes must come out
the same on macOS and Linux. The files carry a fixed producer version, not the running torch's, so a torch upgrade
that exports the same graph keeps the pinned hashes and the published speaker components (rules/DECISIONS.md D-013).
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch

SEGMENTATION_FILE = "pyannote-segmentation-3.0.onnx"
EMBEDDING_FILE = "campplus-sv-zh-en-16k-common-advanced.onnx"
CHUNK_SAMPLES = 160_000
EMBEDDING_FRAMES = 150
OPSET = 17
PRODUCER_VERSION = "2.8.0"  # the torch that first exported the pinned models (D-013)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _load_segmentation(senko: Path) -> torch.nn.Module:
    from pyannote.audio import Model
    from pyannote.audio.core.task import Problem, Resolution, Specifications
    from pyannote.audio.models.segmentation import PyanNet

    weights = senko / "models" / "pyannote_segmentation_3.0" / "pytorch_model.bin"
    with torch.serialization.safe_globals([torch.torch_version.TorchVersion, Specifications, Problem, Resolution,
                                           PyanNet]):
        model = Model.from_pretrained(str(weights), map_location="cpu")
    return model.eval()


def _load_embedding(senko: Path) -> torch.nn.Module:
    source = senko / "tracing" / "coreml" / "camplusplus_coreml.py"
    spec = importlib.util.spec_from_file_location("camplusplus_coreml", source)
    if spec is None or spec.loader is None:
        raise SystemExit(f"cannot load {source}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    model = module.CAMPPlusCoreML(feat_dim=80, embedding_size=192)
    weights = senko / "models" / "speech_campplus_sv_zh_en_16k-common_advanced" / "campplus_cn_en_common.pt"
    model.load_state_dict(torch.load(weights, map_location="cpu", weights_only=True))
    return model.eval()


def _export(model: torch.nn.Module, example: torch.Tensor, path: Path, input_name: str, output_name: str) -> float:
    torch.onnx.export(
        model, (example,), str(path), input_names=[input_name], output_names=[output_name],
        dynamic_axes={input_name: {0: "batch"}, output_name: {0: "batch"}}, opset_version=OPSET,
        do_constant_folding=False, dynamo=False,
    )
    exported = onnx.load(str(path))
    exported.producer_version = PRODUCER_VERSION
    onnx.save(exported, str(path))
    # Check the export against torch on a different batch size than the one traced.
    probe = torch.randn(3, *example.shape[1:]) * example.std()
    with torch.no_grad():
        expected = model(probe).numpy()
    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    actual = session.run(None, {input_name: probe.numpy()})[0]
    return float(np.max(np.abs(expected - actual)))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--senko-src", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(0)

    segmentation = args.out / SEGMENTATION_FILE
    seg_error = _export(_load_segmentation(args.senko_src), torch.randn(1, 1, CHUNK_SAMPLES) * 0.1, segmentation,
                        "audio", "segments")
    embedding = args.out / EMBEDDING_FILE
    emb_error = _export(_load_embedding(args.senko_src), torch.randn(16, EMBEDDING_FRAMES, 80), embedding,
                        "input_features", "embeddings")
    report = {
        "opset": OPSET,
        "torch": torch.__version__,
        "segmentation": {"file": SEGMENTATION_FILE, "sha256": _sha256(segmentation),
                         "size": segmentation.stat().st_size, "max_abs_error_vs_torch": seg_error},
        "embedding": {"file": EMBEDDING_FILE, "sha256": _sha256(embedding),
                      "size": embedding.stat().st_size, "max_abs_error_vs_torch": emb_error},
    }
    json.dump(report, sys.stdout, indent=2)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
