"""Tests for the job queue's retry setting (queue_settings.py).

# Feature: transcription-asr
Tasks: 10.3
"""

from __future__ import annotations

import os
from unittest.mock import patch

from app.infra.queue_settings import read_max_retries

# ---------------------------------------------------------------------------
# Example-based tests — ASR_MAX_RETRIES range validation (Task 10.3)
# Validates: Requirements 9.2
# ---------------------------------------------------------------------------


class TestMaxRetries:
    """Tests for ASR_MAX_RETRIES range validation."""

    def test_default_when_absent(self) -> None:
        """ASR_MAX_RETRIES absent → default 3."""
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ASR_MAX_RETRIES", None)
            assert read_max_retries() == 3

    def test_default_when_empty(self) -> None:
        """ASR_MAX_RETRIES empty → default 3."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": ""}, clear=False):
            assert read_max_retries() == 3

    def test_valid_value_0(self) -> None:
        """ASR_MAX_RETRIES=0 → 0 (no retries)."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "0"}, clear=False):
            assert read_max_retries() == 0

    def test_valid_value_10(self) -> None:
        """ASR_MAX_RETRIES=10 → 10 (max allowed)."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "10"}, clear=False):
            assert read_max_retries() == 10

    def test_valid_value_5(self) -> None:
        """ASR_MAX_RETRIES=5 → 5."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "5"}, clear=False):
            assert read_max_retries() == 5

    def test_out_of_range_negative(self) -> None:
        """ASR_MAX_RETRIES=-1 → default 3 (out of range)."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "-1"}, clear=False):
            assert read_max_retries() == 3

    def test_out_of_range_greater_than_10(self) -> None:
        """ASR_MAX_RETRIES=11 → default 3 (out of range)."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "11"}, clear=False):
            assert read_max_retries() == 3

    def test_out_of_range_100(self) -> None:
        """ASR_MAX_RETRIES=100 → default 3."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "100"}, clear=False):
            assert read_max_retries() == 3

    def test_not_an_integer(self) -> None:
        """ASR_MAX_RETRIES='abc' → default 3."""
        with patch.dict(os.environ, {"ASR_MAX_RETRIES": "abc"}, clear=False):
            assert read_max_retries() == 3
