"""The worker's shutdown grace setting (#1166); deferral and draining are covered in test_queue_postgres."""

from __future__ import annotations

import pytest

from app.worker import shutdown_grace_seconds


def test_shutdown_grace_setting_is_validated(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("WORKER_SHUTDOWN_GRACE_SECONDS", raising=False)
    assert shutdown_grace_seconds() == 540
    monkeypatch.setenv("WORKER_SHUTDOWN_GRACE_SECONDS", "0")
    assert shutdown_grace_seconds() == 0
    monkeypatch.setenv("WORKER_SHUTDOWN_GRACE_SECONDS", "-3")
    assert shutdown_grace_seconds() == 540
    monkeypatch.setenv("WORKER_SHUTDOWN_GRACE_SECONDS", "later")
    assert shutdown_grace_seconds() == 540
