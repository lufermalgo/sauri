"""Credentials come from private files first and are injected into URLs safely."""

from __future__ import annotations

import pytest

from app.infra import secrets
from app.infra.database import get_database_url
from app.infra.secrets import SecretUnavailableError, read_secret, with_password


def test_file_wins_over_value_and_is_stripped(tmp_path, monkeypatch):
    secret_file = tmp_path / "secret"
    secret_file.write_text("from-file\n", encoding="utf-8")
    monkeypatch.setenv("SAMPLE_FILE", str(secret_file))
    monkeypatch.setenv("SAMPLE", "from-env")
    assert read_secret("SAMPLE_FILE", "SAMPLE") == "from-file"


def test_value_fallback_and_absence(monkeypatch):
    monkeypatch.delenv("SAMPLE_FILE", raising=False)
    monkeypatch.setenv("SAMPLE", "from-env")
    assert read_secret("SAMPLE_FILE", "SAMPLE") == "from-env"
    monkeypatch.delenv("SAMPLE")
    assert read_secret("SAMPLE_FILE", "SAMPLE") is None


@pytest.mark.parametrize("content", ["", "  \n"])
def test_empty_file_is_rejected_without_leaking(tmp_path, monkeypatch, content):
    secret_file = tmp_path / "secret"
    secret_file.write_text(content, encoding="utf-8")
    monkeypatch.setenv("SAMPLE_FILE", str(secret_file))
    with pytest.raises(SecretUnavailableError):
        read_secret("SAMPLE_FILE")


def test_missing_file_is_rejected(tmp_path, monkeypatch):
    monkeypatch.setenv("SAMPLE_FILE", str(tmp_path / "absent"))
    with pytest.raises(SecretUnavailableError):
        read_secret("SAMPLE_FILE")


def test_with_password_encodes_and_keeps_host_port_path():
    url = with_password("postgresql+asyncpg://sauri@127.0.0.1:5432/sauri?ssl=disable", "p@ss/word:1")
    assert url == "postgresql+asyncpg://sauri:p%40ss%2Fword%3A1@127.0.0.1:5432/sauri?ssl=disable"
    assert with_password("postgresql+asyncpg://sauri@127.0.0.1:5432/sauri", None) == (
        "postgresql+asyncpg://sauri@127.0.0.1:5432/sauri"
    )


def test_with_password_requires_user():
    with pytest.raises(SecretUnavailableError):
        with_password("postgresql+asyncpg://127.0.0.1:5432/sauri", "x")


def test_database_url_uses_password_file(tmp_path, monkeypatch):
    secret_file = tmp_path / "database_password"
    secret_file.write_text("abc123\n", encoding="utf-8")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://sauri@postgres:5432/sauri")
    monkeypatch.setenv("DATABASE_PASSWORD_FILE", str(secret_file))
    assert get_database_url() == "postgresql+asyncpg://sauri:abc123@postgres:5432/sauri"


def test_database_url_has_no_builtin_default(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(SecretUnavailableError, match="DATABASE_URL"):
        get_database_url()


def test_database_url_without_password_is_rejected_outside_test_mode(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://sauri@postgres:5432/sauri")
    monkeypatch.delenv("DATABASE_PASSWORD_FILE", raising=False)
    monkeypatch.delenv("APP_ENV", raising=False)
    with pytest.raises(SecretUnavailableError, match="DATABASE_PASSWORD_FILE"):
        get_database_url()
    monkeypatch.setenv("APP_ENV", "test")
    assert get_database_url() == "postgresql+asyncpg://sauri@postgres:5432/sauri"


def test_database_url_keeps_sqlite_and_explicit_passwords(monkeypatch):
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.setenv("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
    assert get_database_url() == "sqlite+aiosqlite:///:memory:"
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://sauri:explicit@postgres:5432/sauri")
    assert get_database_url().endswith("sauri:explicit@postgres:5432/sauri")


def test_secret_source_reports_kind_without_reading_the_value(tmp_path, monkeypatch):
    secret_file = tmp_path / "secret"
    secret_file.write_text("super-private\n", encoding="utf-8")
    monkeypatch.setenv("SAMPLE_FILE", str(secret_file))
    assert secrets.secret_source("SAMPLE_FILE", "SAMPLE") == "file"
    monkeypatch.setenv("SAMPLE_FILE", str(tmp_path / "absent"))
    assert secrets.secret_source("SAMPLE_FILE", "SAMPLE") == "missing"
    monkeypatch.delenv("SAMPLE_FILE")
    monkeypatch.setenv("SAMPLE", "super-private")
    assert secrets.secret_source("SAMPLE_FILE", "SAMPLE") == "env"
    monkeypatch.delenv("SAMPLE")
    assert secrets.secret_source("SAMPLE_FILE", "SAMPLE") == "missing"


def test_startup_log_names_sources_and_never_values(tmp_path, monkeypatch, caplog):
    import logging

    secret_file = tmp_path / "database_password"
    secret_file.write_text("super-private\n", encoding="utf-8")
    monkeypatch.setenv("DATABASE_PASSWORD_FILE", str(secret_file))
    monkeypatch.setenv("JWT_SECRET", "super-private-jwt")
    monkeypatch.delenv("JWT_SECRET_FILE", raising=False)
    with caplog.at_level(logging.INFO, logger="test.startup"):
        secrets.log_secret_sources(logging.getLogger("test.startup"))
    assert "database_password=file" in caplog.text
    assert "jwt_secret=env" in caplog.text
    assert "super-private" not in caplog.text
    # Only the credentials the app still reads are reported.
    assert "queue" not in caplog.text and "object_store" not in caplog.text
