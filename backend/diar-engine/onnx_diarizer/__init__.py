"""Senko's speaker diarization on ONNX Runtime (CPU), for platforms without Core ML."""

from .pipeline import ModelIntegrityError, OnnxDiarizer

__all__ = ["ModelIntegrityError", "OnnxDiarizer"]
