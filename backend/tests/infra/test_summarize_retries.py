"""#1045: `summarize` retries once, after a fixed delay (the queue parks the retry; see test_queue_postgres)."""

from __future__ import annotations

import pytest

from app.infra.queue_settings import read_max_retries, read_retry_delay


@pytest.fixture(autouse=True)
def clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "ASR_MAX_RETRIES", "DIARIZATION_MAX_RETRIES", "SUMMARIZE_MAX_RETRIES", "SUMMARIZE_RETRY_DELAY_SECONDS",
    ):
        monkeypatch.delenv(name, raising=False)


def test_summarize_defaults_to_one_retry_without_changing_other_topics(monkeypatch: pytest.MonkeyPatch) -> None:
    assert read_max_retries("summarize") == 1
    assert read_max_retries("transcribe") == 3 and read_max_retries("diarize") == 3
    monkeypatch.setenv("ASR_MAX_RETRIES", "7")  # the shared ASR setting no longer governs summaries
    assert read_max_retries("summarize") == 1 and read_max_retries("transcribe") == 7


@pytest.mark.parametrize("raw,expected", [("0", 0), ("4", 4), ("10", 10), ("11", 1), ("-1", 1), ("x", 1), ("", 1)])
def test_summarize_max_retries_is_read_from_its_own_variable(
    monkeypatch: pytest.MonkeyPatch, raw: str, expected: int,
) -> None:
    monkeypatch.setenv("SUMMARIZE_MAX_RETRIES", raw)
    assert read_max_retries("summarize") == expected


@pytest.mark.parametrize("raw,expected", [
    (None, 30.0), ("", 30.0), ("0", 0.0), ("45", 45.0), ("2.5", 2.5), ("3600", 3600.0),
    ("-1", 30.0), ("3601", 30.0), ("abc", 30.0), ("nan", 30.0), ("inf", 30.0),
])
def test_summarize_retry_delay_configuration(monkeypatch: pytest.MonkeyPatch, raw: str | None, expected: float) -> None:
    if raw is not None:
        monkeypatch.setenv("SUMMARIZE_RETRY_DELAY_SECONDS", raw)
    assert read_retry_delay("summarize") == expected


@pytest.mark.parametrize("topic", ["transcribe", "diarize", "summarize.failed", "transcribe.failed"])
def test_other_topics_retry_immediately(monkeypatch: pytest.MonkeyPatch, topic: str) -> None:
    monkeypatch.setenv("SUMMARIZE_RETRY_DELAY_SECONDS", "99")
    assert read_retry_delay(topic) == 0.0
