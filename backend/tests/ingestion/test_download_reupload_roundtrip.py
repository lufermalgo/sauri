"""A downloaded recording carries its real format and goes straight back in as a new meeting.

Runs the real routers end to end against a folder object store: upload a synthetic recording,
ask for its download link, follow it, and upload the saved file again. Only the job queue is
replaced. Recordings are stored under keys with no extension and, until now, with no media
type, so this also covers the ones saved before downloads named the format.
"""

from __future__ import annotations

import io
import json
import math
import struct
import uuid
import wave
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import unquote, urlsplit

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.auth.token import create_token
from app.infra.models import Meeting, RecordingMediaSource, SessionRecording
from app.ingestion import router as ingestion_router
from app.ingestion.upload_limits import detect_container
from app.main import app
from tests import media_samples
from tests.meetings.conftest import api_db_url as api_db_url

OWNER_ID = "roundtrip-owner"


def _synthetic_wav(seconds: float = 0.25, rate: int = 16000) -> bytes:
    """A real, decodable mono tone: no recorded voice."""
    frames = b"".join(
        struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * n / rate)))
        for n in range(int(seconds * rate))
    )
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(rate)
        output.writeframes(frames)
    return buffer.getvalue()


def _headers() -> dict[str, str]:
    token = create_token(OWNER_ID, f"{OWNER_ID}@example.com", "Roundtrip Test", True)
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
async def client(
    api_db_url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[AsyncClient]:
    key = tmp_path / "capability-key"
    key.write_text("synthetic-media-signing-key")
    monkeypatch.setenv("OBJECT_STORE_KIND", "filesystem")
    monkeypatch.setenv("SAURI_RECORDINGS_DIR", str(tmp_path / "recordings"))
    monkeypatch.setenv("SAURI_RECORDING_CAPABILITY_KEY_FILE", str(key))
    queue = SimpleNamespace(connect=AsyncMock(), publish=AsyncMock(), disconnect=AsyncMock())
    monkeypatch.setattr(ingestion_router, "_get_queue", Mock(return_value=queue))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        yield http


async def _upload(
    client: AsyncClient, content: bytes, filename: str, content_type: str, presence: str
) -> str:
    meeting_id = str(uuid.uuid4())
    data = {
        "meeting_id": meeting_id, "idempotency_key": str(uuid.uuid4()),
        "capture_origin": "web_upload", "duration_seconds": 1, "video_presence": presence,
        "recorded_at": "2026-11-03T12:00:00+00:00",
    }
    response = await client.post(
        "/api/v1/ingestion/upload", headers=_headers(),
        data={"data": json.dumps(data)}, files={"audio": (filename, content, content_type)},
    )
    assert response.status_code in (200, 201, 202), response.text
    assert response.json()["meeting_id"] == meeting_id
    return meeting_id


async def _forget_media_type(api_db_url: str, meeting_id: str) -> None:
    """Make the recording look like one saved before downloads named the format."""
    engine = create_async_engine(api_db_url)
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with factory() as session, session.begin():
        recording_id = await session.scalar(
            select(SessionRecording.id).where(SessionRecording.meeting_id == meeting_id)
        )
        changed = await session.execute(
            update(RecordingMediaSource)
            .where(RecordingMediaSource.recording_id == recording_id)
            .values(mime_type="application/octet-stream")
        )
        assert changed.rowcount >= 1
    await engine.dispose()


async def _title(api_db_url: str, meeting_id: str) -> str | None:
    engine = create_async_engine(api_db_url)
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with factory() as session:
        title = await session.scalar(select(Meeting.title).where(Meeting.id == meeting_id))
    await engine.dispose()
    return title


def _attachment_name(disposition: str) -> str:
    assert disposition.startswith("attachment;")
    encoded = disposition.split("filename*=utf-8''", 1)[1]
    return unquote(encoded)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "presence", "extension", "content_type"),
    [
        (_synthetic_wav(), "absent", "wav", "audio/wav"),
        (media_samples.WEBM + b"\x00" * 64, "absent", "webm", "audio/webm"),
        (media_samples.WEBM + b"\x00" * 64, "muxed", "webm", "video/webm"),
        (media_samples.MP4 + b"\x00" * 64, "absent", "m4a", "audio/mp4"),
        (media_samples.MP4 + b"\x00" * 64, "muxed", "mp4", "video/mp4"),
        (media_samples.OGG + b"\x00" * 64, "absent", "ogg", "audio/ogg"),
        (media_samples.FLAC + b"\x00" * 64, "absent", "flac", "audio/flac"),
        (media_samples.MP3_ID3 + b"\x00" * 64, "absent", "mp3", "audio/mpeg"),
    ],
)
async def test_downloaded_recording_is_accepted_as_a_new_upload(
    client: AsyncClient, api_db_url: str,
    content: bytes, presence: str, extension: str, content_type: str,
) -> None:
    first = await _upload(client, content, "Weekly sync", "application/octet-stream", presence)
    await _forget_media_type(api_db_url, first)
    renamed = await client.patch(  # a typed title with characters no file system accepts
        f"/api/v1/meetings/{first}", headers=_headers(), json={"title": "Plan: Q3 / ventas"}
    )
    assert renamed.status_code == 200, renamed.text

    link = await client.get(f"/api/v1/meetings/{first}/media-download", headers=_headers())
    assert link.status_code == 200, link.text
    body = link.json()
    # recorded_at is noon UTC on Nov 3, the day on any clock from UTC-11 to UTC+11.
    day = datetime(2026, 11, 3, 12, tzinfo=UTC).astimezone().date().isoformat()
    assert body["filename"] == f"Plan Q3 ventas {day}.{extension}"

    saved = await client.get(urlsplit(body["url"]).path)
    assert saved.status_code == 200
    assert saved.content == content
    assert saved.headers["content-type"] == content_type
    assert _attachment_name(saved.headers["content-disposition"]) == body["filename"]

    # The browser hands the saved file back with the name and type it got.
    again = await _upload(
        client, saved.content, body["filename"], saved.headers["content-type"], presence
    )
    assert again != first
    assert detect_container(saved.content[:16]) is not None
    assert await _title(api_db_url, again) == body["filename"]
