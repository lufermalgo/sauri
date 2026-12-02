"""Senko's diarization pipeline with ONNX Runtime on the CPU instead of Core ML or torch.

Each step mirrors Senko at the commit pinned in ``requirements-native.txt``: the pyannote VAD of
``senko/vad_coreml/vad_lib.swift``, the subsegments, features, CAM++ input and segment assembly of
``senko/diarizer.py`` (Core ML path), and Senko's own clustering (``clustering.py``). ``OnnxDiarizer.diarize``
returns the same dictionary as ``senko.Diarizer.diarize``.
"""

from __future__ import annotations

import hashlib
import json
import os
import wave
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

import numpy as np
import yaml

from .features import SAMPLE_RATE, fbank

PACKAGE_DIR = Path(__file__).resolve().parent
MODELS_ENV = "SAURI_DIAR_ONNX_MODELS"

VAD_CHUNK = 160_000  # 10 s windows, no overlap, the last one zero padded
VAD_FRAME_STEP = 0.016875  # seconds per pyannote output frame
VAD_BATCH = 32
EMBEDDING_FRAMES = 150  # the Core ML model's fixed input length
EMBEDDING_BATCH = 64
SUBSEGMENT_BATCH = 512
SPECTRAL_LIMIT_S = 1200.0  # spectral clustering below 20 min, UMAP + HDBSCAN above


class ModelIntegrityError(RuntimeError):
    """A model file is missing or does not match the pinned SHA-256."""


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _verified_model(directory: Path, entry: dict[str, Any]) -> Path:
    path = directory / entry["file"]
    if not path.is_file() or _sha256(path) != entry["sha256"]:
        raise ModelIntegrityError(f"{entry['file']} is missing or does not match its pinned hash")
    return path


def read_wav(path: str | os.PathLike[str]) -> np.ndarray:
    """16 kHz mono 16-bit samples, as Senko requires."""
    with wave.open(str(path), "rb") as wav:
        if wav.getnchannels() != 1 or wav.getframerate() != SAMPLE_RATE or wav.getsampwidth() != 2:
            raise ValueError("audio must be 16 kHz mono 16-bit WAV")
        return np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")


def speech_frames_to_segments(speech: np.ndarray, chunk_offset: float) -> list[tuple[float, float]]:
    """One chunk's per-frame speech flags as (start, end) seconds, as the Swift VAD does."""
    segments = []
    start: float | None = None
    for index, active in enumerate(speech):
        current = chunk_offset + index * VAD_FRAME_STEP
        if active and start is None:
            start = current
        elif not active and start is not None:
            segments.append((start, current))
            start = None
    if start is not None:
        segments.append((start, chunk_offset + len(speech) * VAD_FRAME_STEP))
    return segments


def merge_vad_segments(segments: Sequence[tuple[float, float]], min_duration_on: float,
                       min_duration_off: float) -> list[tuple[float, float]]:
    if not segments:
        return []
    ordered = sorted(segments, key=lambda segment: segment[0])
    merged = []
    current = ordered[0]
    for following in ordered[1:]:
        if following[0] - current[1] <= min_duration_off:
            current = (current[0], max(current[1], following[1]))
        else:
            merged.append(current)
            current = following
    merged.append(current)
    return [segment for segment in merged if segment[1] - segment[0] >= min_duration_on]


def generate_subsegments(vad_segments: Sequence[tuple[float, float]], accurate: bool) -> list[tuple[float, float]]:
    duration = 1.45 if accurate else 1.5
    shift = duration / (3.0 if accurate else 2.5)
    subsegments = []
    for start, end in vad_segments:
        sub_start = start
        while sub_start + duration < end:
            subsegments.append((sub_start, sub_start + duration))
            sub_start += shift
        if sub_start < end:
            sub_start = min(end - duration, sub_start)
            subsegments.append((sub_start, end))
    return subsegments


def fixed_length(features: np.ndarray) -> np.ndarray:
    """Zero pad (or center crop) to the Core ML model's 150 frames."""
    frames = features.shape[0]
    out = np.zeros((EMBEDDING_FRAMES, features.shape[1]), dtype=np.float32)
    if frames <= EMBEDDING_FRAMES:
        out[:frames] = features
    else:
        start = (frames - EMBEDDING_FRAMES) // 2
        out[:] = features[start:start + EMBEDDING_FRAMES]
    return out


def _batches(items: Sequence[Any], size: int) -> Iterator[Sequence[Any]]:
    for start in range(0, len(items), size):
        yield items[start:start + size]


class OnnxDiarizer:
    def __init__(self, mer_cos: float | None = None, models_dir: str | os.PathLike[str] | None = None,
                 min_duration_on: float = 0.25, min_duration_off: float = 0.1, warmup: bool = True,
                 threads: int | None = None) -> None:
        import onnxruntime as ort

        pins = json.loads((PACKAGE_DIR / "models.json").read_text(encoding="utf-8"))
        directory = Path(models_dir or os.environ.get(MODELS_ENV) or PACKAGE_DIR / "models")
        options = ort.SessionOptions()
        if threads:
            options.intra_op_num_threads = threads
        providers = ["CPUExecutionProvider"]
        self.vad_session = ort.InferenceSession(
            str(_verified_model(directory, pins["segmentation"])), options, providers=providers)
        self.embedding_session = ort.InferenceSession(
            str(_verified_model(directory, pins["embedding"])), options, providers=providers)
        self.min_duration_on = min_duration_on
        self.min_duration_off = min_duration_off

        from .clustering import CommonClustering

        configs = []
        for name in ("spectral.yaml", "umap_hdbscan.yaml"):
            config = yaml.safe_load((PACKAGE_DIR / "conf" / name).read_text(encoding="utf-8"))["cluster"]["args"]
            if mer_cos is not None:
                if not 0 < mer_cos <= 1:
                    raise ValueError("mer_cos must be > 0 and <= 1")
                config["mer_cos"] = mer_cos
            configs.append(config)
        self.spectral_cluster = CommonClustering(**configs[0])
        self.umap_hdbscan_cluster = CommonClustering(**configs[1])
        if warmup:
            # Compiles UMAP's numba code now instead of during the first long meeting.
            self.umap_hdbscan_cluster(np.random.default_rng(0).standard_normal((4250, 192)).astype(np.float32))

    # -- voice activity -------------------------------------------------------------------------------------------

    def vad(self, samples: np.ndarray) -> list[tuple[float, float]]:
        starts = list(range(0, samples.shape[0], VAD_CHUNK))
        segments: list[tuple[float, float]] = []
        for group in _batches(starts, VAD_BATCH):
            batch = np.zeros((len(group), 1, VAD_CHUNK), dtype=np.float32)
            for row, start in enumerate(group):
                piece = samples[start:start + VAD_CHUNK]
                batch[row, 0, : piece.shape[0]] = piece.astype(np.float32) / np.float32(32768.0)
            scores = self.vad_session.run(None, {"audio": batch})[0]
            for row, start in enumerate(group):
                speech = scores[row].argmax(axis=-1) != 0  # powerset class 0 is silence
                segments.extend(speech_frames_to_segments(speech, start / SAMPLE_RATE))
        return merge_vad_segments(segments, self.min_duration_on, self.min_duration_off)

    # -- embeddings -----------------------------------------------------------------------------------------------

    def embed_features(self, features: Sequence[np.ndarray]) -> np.ndarray:
        outputs = []
        for group in _batches(features, EMBEDDING_BATCH):
            batch = np.stack([fixed_length(item) for item in group])
            outputs.append(self.embedding_session.run(None, {"input_features": batch})[0])
        return np.concatenate(outputs) if outputs else np.zeros((0, 192), dtype=np.float32)

    def embeddings(self, samples: np.ndarray, subsegments: Sequence[tuple[float, float]]) -> np.ndarray:
        parts = [self.embed_features(fbank(samples, group)) for group in _batches(subsegments, SUBSEGMENT_BATCH)]
        return np.concatenate(parts) if parts else np.zeros((0, 192), dtype=np.float32)

    # -- pipeline -------------------------------------------------------------------------------------------------

    def diarize(self, wav_path: str | os.PathLike[str], accurate: bool | None = None,
                generate_colors: bool = False) -> dict[str, Any] | None:
        del generate_colors  # Sauri never asks for Senko's display colors
        samples = read_wav(wav_path)
        vad_segments = self.vad(samples)
        if not vad_segments:
            return None
        # Senko turns accurate mode on by default only on CUDA; Sauri always passes accurate=True.
        subsegments = generate_subsegments(vad_segments, bool(accurate))
        embeddings = self.embeddings(samples, subsegments)
        raw_segments, merged_segments, centroids = self._assemble(embeddings, subsegments)
        return {
            "raw_segments": raw_segments,
            "raw_speakers_detected": len({segment["speaker"] for segment in raw_segments}),
            "merged_speakers_detected": len({segment["speaker"] for segment in merged_segments}),
            "merged_segments": merged_segments,
            "speaker_centroids": centroids,
            "vad": vad_segments,
        }

    def cluster(self, embeddings: np.ndarray, length_s: float) -> np.ndarray:
        if length_s < SPECTRAL_LIMIT_S:
            return self.spectral_cluster(embeddings)
        return self.umap_hdbscan_cluster(embeddings)

    def _assemble(self, embeddings: np.ndarray, subsegments: Sequence[tuple[float, float]]
                  ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, np.ndarray]]:
        """Senko's ``_perform_clustering`` after the clustering call, unchanged."""
        labels = self.cluster(embeddings, subsegments[-1][1])
        new_labels = np.zeros(len(labels), dtype=int)
        uniq = np.unique(labels)
        for index, label in enumerate(uniq):
            new_labels[labels == label] = index

        centroids = {}
        for speaker_idx in range(len(uniq)):
            centroids[f"SPEAKER_{speaker_idx + 1:02d}"] = np.mean(embeddings[new_labels == speaker_idx], axis=0)

        segments: list[dict[str, Any]] = []
        for i, ((seg_st, seg_ed), label) in enumerate(zip(subsegments, new_labels, strict=True)):
            seg_st = max(0.0, float(seg_st))
            seg_ed = max(0.0, float(seg_ed))
            speaker_id = f"SPEAKER_{label + 1:02d}"
            if i == 0:
                segments.append({"speaker": speaker_id, "start": seg_st, "end": seg_ed})
            elif speaker_id == segments[-1]["speaker"]:
                if seg_st > segments[-1]["end"]:
                    segments.append({"speaker": speaker_id, "start": seg_st, "end": seg_ed})
                else:
                    segments[-1]["end"] = seg_ed
            else:
                if seg_st < segments[-1]["end"]:
                    midpoint = max(0.0, (segments[-1]["end"] + seg_st) / 2)
                    segments[-1]["end"] = midpoint
                    seg_st = midpoint
                segments.append({"speaker": speaker_id, "start": seg_st, "end": seg_ed})

        raw_segments = segments
        merged_segments = _merge_segments(segments)

        speaker_times: dict[str, float] = {}
        for segment in raw_segments:
            speaker_times[segment["speaker"]] = (
                speaker_times.get(segment["speaker"], 0) + segment["end"] - segment["start"])
        ranked = sorted(speaker_times.items(), key=lambda item: item[1], reverse=True)
        mapping = {old: f"SPEAKER_{index:02d}" for index, (old, _) in enumerate(ranked, 1)}
        updated = set()
        for segment in raw_segments + merged_segments:
            if id(segment) in updated:
                continue
            segment["speaker"] = mapping[segment["speaker"]]
            updated.add(id(segment))
        centroids = {mapping[old]: value for old, value in centroids.items() if old in mapping}
        return raw_segments, merged_segments, centroids


def _merge_segments(segments: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """Senko's ``_merge_segments``: join same-speaker gaps of up to 4 s, then drop turns of 0.78 s or less."""
    copies = [segment.copy() for segment in segments]
    merged: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for segment in copies:
        if current is None:
            current = segment
        elif current["speaker"] == segment["speaker"] and segment["start"] - current["end"] <= 4:
            current["end"] = segment["end"]
        else:
            merged.append(current)
            current = segment
    if current is not None:
        merged.append(current)
    i = 0
    while i < len(merged):
        segment = merged[i]
        if segment["end"] - segment["start"] <= 0.78:
            if 0 < i < len(merged) - 1 and merged[i - 1]["speaker"] == merged[i + 1]["speaker"]:
                merged[i - 1]["end"] = merged[i + 1]["end"]
                merged.pop(i + 1)
            merged.pop(i)
        else:
            i += 1
    return merged
