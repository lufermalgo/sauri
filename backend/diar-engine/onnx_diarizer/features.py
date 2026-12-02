"""Kaldi-style 80-bin log mel filterbank, a numpy port of Senko's C++ extractor (``senko/fbank_extractor``).

Same constants and order of operations as the C++ code, so CAM++ sees the same input on every platform: 25 ms
frames every 10 ms (snip edges), DC removal, pre-emphasis 0.97 (the first sample too), povey window, a 512-point
FFT of which the first 256 power bins are used, 80 mel bins from 20 Hz to Nyquist, log with a FLT_EPSILON floor,
and the per-subsegment mean removed.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

SAMPLE_RATE = 16_000
FRAME_LENGTH = 400
FRAME_SHIFT = 160
FFT_SIZE = 512
MEL_BINS = 80
LOW_FREQ = 20.0
PRE_EMPHASIS = 0.97
_FLT_EPSILON = float(np.finfo(np.float32).eps)


def _mel(freq: np.ndarray | float) -> np.ndarray:
    return 1127.0 * np.log(1.0 + np.asarray(freq, dtype=np.float64) / 700.0)


def _mel_matrix() -> np.ndarray:
    """Triangular filters over the first FFT_SIZE/2 bins, as ``MelBankProcessor::init_mel_bins`` builds them."""
    num_fft_bins = FFT_SIZE // 2
    mel_low = float(_mel(LOW_FREQ))
    mel_high = float(_mel(SAMPLE_RATE / 2))
    delta = (mel_high - mel_low) / (MEL_BINS + 1)
    mel = _mel(np.arange(num_fft_bins) * (SAMPLE_RATE / FFT_SIZE))
    weights = np.zeros((MEL_BINS, num_fft_bins), dtype=np.float64)
    for index in range(MEL_BINS):
        left = mel_low + index * delta
        middle = mel_low + (index + 1) * delta
        right = mel_low + (index + 2) * delta
        inside = (mel > left) & (mel < right)
        rising = inside & (mel <= middle)
        falling = inside & (mel > middle)
        weights[index, rising] = (mel[rising] - left) / (middle - left)
        weights[index, falling] = (right - mel[falling]) / (right - middle)
    return weights.T.astype(np.float32)  # (256, 80)


_WINDOW = np.power(0.5 - 0.5 * np.cos(2 * np.pi * np.arange(FRAME_LENGTH) / (FRAME_LENGTH - 1)), 0.85)
_WINDOW = _WINDOW.astype(np.float32)
_MEL = _mel_matrix()


def _segment_samples(samples: np.ndarray, start: float, end: float) -> np.ndarray:
    """The subsegment's samples as float32 in [-1, 1), padded with zeros to one frame (C++ truncation rules)."""
    # Senko hands the bounds to C++ as float32 and multiplies in float32; the same rounding picks the same samples.
    total = samples.shape[0]
    start32, end32, rate32 = np.float32(start), np.float32(end), np.float32(SAMPLE_RATE)
    # A voice segment shorter than a subsegment yields a negative start; the Mac build's float-to-size_t cast
    # saturates it to 0.
    first = max(0, int(start32 * rate32))
    length = int(np.float32(end32 - start32) * rate32)
    if length == 0:
        length = 1
    if first >= total:
        length = 0
    elif first + length > total:
        length = total - first
    piece = samples[first:first + length].astype(np.float32) / np.float32(32768.0)
    if piece.shape[0] < FRAME_LENGTH:
        piece = np.pad(piece, (0, FRAME_LENGTH - piece.shape[0]))
    return piece


def _frames(piece: np.ndarray) -> np.ndarray:
    count = 1 + (piece.shape[0] - FRAME_LENGTH) // FRAME_SHIFT
    return np.lib.stride_tricks.as_strided(
        piece, shape=(count, FRAME_LENGTH), strides=(piece.strides[0] * FRAME_SHIFT, piece.strides[0])
    )


def fbank(samples: np.ndarray, subsegments: Sequence[tuple[float, float]]) -> list[np.ndarray]:
    """Mean-normalized (frames, 80) features for each subsegment of 16 kHz int16 ``samples``."""
    pieces = [_frames(_segment_samples(samples, start, end)) for start, end in subsegments]
    if not pieces:
        return []
    counts = [piece.shape[0] for piece in pieces]
    frames = np.concatenate(pieces).astype(np.float32)
    frames -= frames.mean(axis=1, keepdims=True)
    emphasized = np.empty_like(frames)
    emphasized[:, 1:] = frames[:, 1:] - PRE_EMPHASIS * frames[:, :-1]
    emphasized[:, 0] = frames[:, 0] - PRE_EMPHASIS * frames[:, 0]
    emphasized *= _WINDOW
    spectrum = np.fft.rfft(emphasized, n=FFT_SIZE, axis=1)[:, : FFT_SIZE // 2]
    power = (spectrum.real**2 + spectrum.imag**2).astype(np.float32)
    energies = np.log(np.maximum(power @ _MEL, _FLT_EPSILON))
    features = []
    offset = 0
    for count in counts:
        block = energies[offset:offset + count]
        features.append(block - block.mean(axis=0, keepdims=True))
        offset += count
    return features
