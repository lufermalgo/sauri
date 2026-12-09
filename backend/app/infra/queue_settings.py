"""Per-topic delivery settings of the job queue: retries, the pause before a retry, the deferral pause."""

from __future__ import annotations

import logging
import math
import os

logger = logging.getLogger(__name__)

_MAX_RETRIES_MIN = 0
_MAX_RETRIES_MAX = 10
_MAX_RETRIES_DEFAULT = 3

# Map of topic → environment variable for retries
_TOPIC_TO_ENV_RETRIES: dict[str, str] = {
    "transcribe": "ASR_MAX_RETRIES",
    "diarize": "DIARIZATION_MAX_RETRIES",
    "summarize": "SUMMARIZE_MAX_RETRIES",
}
# Topics whose default differs from _MAX_RETRIES_DEFAULT. A summary occupies the single
# heavy engine for up to ~25 minutes per attempt, so one retry is the most it can afford.
_TOPIC_DEFAULT_RETRIES: dict[str, int] = {"summarize": 1}

# Topic → (environment variable, default seconds) of the fixed pause before a retry.
# Topics absent here retry immediately.
_RETRY_DELAY_ENV: dict[str, tuple[str, float]] = {"summarize": ("SUMMARIZE_RETRY_DELAY_SECONDS", 30.0)}
_RETRY_DELAY_MAX_S = 3600.0
_DEFER_DELAY_DEFAULT_S = 30.0


def read_max_retries(topic: str = "transcribe") -> int:
    """Reads the retries environment variable for the given topic.

    Topic map:
    - "transcribe" → ASR_MAX_RETRIES
    - "diarize" → DIARIZATION_MAX_RETRIES
    - "summarize" → SUMMARIZE_MAX_RETRIES (default 1)

    Valid range: 0-10. Default: 3 (1 for "summarize").
    """
    env_var = _TOPIC_TO_ENV_RETRIES.get(topic, "ASR_MAX_RETRIES")
    default = _TOPIC_DEFAULT_RETRIES.get(topic, _MAX_RETRIES_DEFAULT)
    raw = os.environ.get(env_var, "")
    if not raw.strip():
        return default
    try:
        value = int(raw.strip())
    except ValueError:
        logger.warning(
            "%s='%s' is not a valid integer. Using default %d.",
            env_var,
            raw,
            default,
        )
        return default
    if value < _MAX_RETRIES_MIN or value > _MAX_RETRIES_MAX:
        logger.warning(
            "%s=%d out of range [%d, %d]. Using default %d.",
            env_var,
            value,
            _MAX_RETRIES_MIN,
            _MAX_RETRIES_MAX,
            default,
        )
        return default
    return value


def read_retry_delay(topic: str) -> float:
    """Seconds to wait before a retry of `topic` is redelivered (0 = immediately)."""
    if topic not in _RETRY_DELAY_ENV:
        return 0.0
    env_var, default = _RETRY_DELAY_ENV[topic]
    raw = os.environ.get(env_var, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        value = math.nan
    if not math.isfinite(value) or value < 0 or value > _RETRY_DELAY_MAX_S:
        logger.warning("%s='%s' must be between 0 and %d. Using default %g.", env_var, raw, _RETRY_DELAY_MAX_S, default)
        return default
    return value


def read_defer_delay() -> float:
    """Seconds a deferred delivery waits before it is offered again (QUEUE_DEFER_SECONDS)."""
    raw = os.environ.get("QUEUE_DEFER_SECONDS", "").strip()
    try:
        value = float(raw) if raw else _DEFER_DELAY_DEFAULT_S
    except ValueError:
        value = math.nan
    if not math.isfinite(value) or value <= 0 or value > _RETRY_DELAY_MAX_S:
        logger.warning(
            "QUEUE_DEFER_SECONDS='%s' must be between 0 and %d. Using default %g.",
            raw, _RETRY_DELAY_MAX_S, _DEFER_DELAY_DEFAULT_S,
        )
        return _DEFER_DELAY_DEFAULT_S
    return value
