"""Owner-scoped, attachment-forcing download link for a recording's video (or audio)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.auth.token import create_token
from app.infra.models import Meeting, SessionRecording
from app.meetings.download_filename import media_extension, media_filename
from app.meetings.signed_urls import download_url_ttl_seconds

OWNER_ID = "download-owner"
OTHER_USER_ID = "download-other"


def _auth_header(user_id: str = OWNER_ID) -> dict[str, str]:
    token = create_token(user_id, f"{user_id}@sauri.local", "Download Test", True)
    return {"Authorization": f"Bearer {token}"}


RECORDED_AT = datetime(2026, 11, 3, 12, 0, tzinfo=UTC)
# The name carries the day on the computer's clock, as the library shows it.
DAY = RECORDED_AT.astimezone().date().isoformat()


async def _meeting(
    api_db_url: str, *, title: str | None, with_recording: bool = True,
    recorded_at: datetime | None = RECORDED_AT,
) -> str:
    engine = create_async_engine(api_db_url, echo=False)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    meeting_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    async with session_factory() as session, session.begin():
        session.add(
            Meeting(
                id=meeting_id,
                meet_link="https://meet.google.com/abc-defg-hij",
                origin="link",
                calendar_invite_id=None,
                scheduled_start_time=None,
                process_state="completed",
                failure_cause=None,
                created_by=OWNER_ID,
                created_at=now,
                recorded_at=recorded_at,
                title=title,
            )
        )
        if with_recording:
            session.add(
                SessionRecording(
                    id=str(uuid.uuid4()),
                    meeting_id=meeting_id,
                    idempotency_key=str(uuid.uuid4()),
                    capture_origin="chrome_extension",
                    audio_ref="private/test/audio.webm",
                    video_ref=None,
                    duration_seconds=45,
                    interrupted=False,
                    expires_at=None,
                    finished_at=now,
                )
            )
    await engine.dispose()
    return meeting_id


class _Store:
    def __init__(self, sniffed: str | None = None) -> None:
        self.downloads: list[tuple[str, str, int]] = []
        self.download_types: list[str | None] = []
        self.sniffs: list[tuple[str, bool]] = []
        self.reads: list[str] = []
        self.sniffed = sniffed

    async def media_content_type(self, reference: str, *, video: bool = False) -> str | None:
        self.sniffs.append((reference, video))
        if self.sniffed == "missing":
            raise FileNotFoundError(reference)
        return self.sniffed

    async def temporary_read_url(self, reference: str, ttl_seconds: int = 3600) -> str:
        self.reads.append(reference)
        return "https://media.example.test/playback"

    async def temporary_download_url(
        self, reference: str, filename: str, ttl_seconds: int = 300,
        content_type: str | None = None,
    ) -> str:
        self.downloads.append((reference, filename, ttl_seconds))
        self.download_types.append(content_type)
        return f"https://media.example.test/download/{len(self.downloads)}"


def _source(object_ref: str, mime_type: str | None, offset: int | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        id=object_ref, object_ref=object_ref, mime_type=mime_type, video_offset_ms=offset
    )


def _inventory(monkeypatch: pytest.MonkeyPatch, presence: str, audio: Any, videos: Any = ()) -> None:
    from app.meetings import service

    async def inventory(session: AsyncSession, recording_id: str) -> SimpleNamespace:
        return SimpleNamespace(
            video_presence=presence,
            duration_seconds=45,
            audio_source=audio,
            video_sources=list(videos),
        )

    monkeypatch.setattr(service, "load_playback_source_inventory", inventory)


def _store(monkeypatch: pytest.MonkeyPatch, sniffed: str | None = None) -> _Store:
    from app.meetings import router

    store = _Store(sniffed)
    monkeypatch.setattr(router, "_get_object_store", lambda: store)
    return store


def _url(meeting_id: str) -> str:
    return f"/api/v1/meetings/{meeting_id}/media-download"


@pytest.mark.asyncio
async def test_requires_authentication(api_client: AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    store = _store(monkeypatch)
    response = await api_client.get(_url(str(uuid.uuid4())))
    assert response.status_code == 401
    assert store.downloads == []


@pytest.mark.asyncio
async def test_non_owner_and_missing_meetings_are_indistinguishable(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(monkeypatch)
    meeting_id = await _meeting(api_db_url, title="Weekly sync")
    responses = [
        await api_client.get(_url(identifier), headers=_auth_header(OTHER_USER_ID))
        for identifier in (meeting_id, str(uuid.uuid4()))
    ]
    assert [r.status_code for r in responses] == [404, 404]
    assert responses[0].json() == responses[1].json()
    assert "private/" not in responses[0].text
    assert store.downloads == []


@pytest.mark.asyncio
async def test_meeting_without_recording_has_no_download(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(monkeypatch)
    meeting_id = await _meeting(api_db_url, title="Empty", with_recording=False)
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.status_code == 404
    assert store.downloads == []


@pytest.mark.asyncio
async def test_owner_gets_a_short_lived_attachment_link_named_after_the_title(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(monkeypatch)
    meeting_id = await _meeting(api_db_url, title="Caf\u00e9: plan Q3 / sales")
    _inventory(monkeypatch, "muxed", _source("private/test/muxed.webm", "video/webm"))
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.status_code == 200
    body = response.json()
    assert body == {
        "url": "https://media.example.test/download/1",
        "filename": f"Caf\u00e9 plan Q3 sales {DAY}.webm",
        "expires_in_seconds": 300,
    }
    assert store.downloads == [
        ("private/test/muxed.webm", f"Caf\u00e9 plan Q3 sales {DAY}.webm", 300)
    ]
    assert store.reads == []
    assert "private/" not in response.text


@pytest.mark.asyncio
async def test_download_link_lifetime_follows_the_environment(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(monkeypatch)
    meeting_id = await _meeting(api_db_url, title="Sync")
    monkeypatch.setenv("DOWNLOAD_URL_TTL_SECONDS", "120")
    monkeypatch.setenv("PLAYBACK_URL_TTL_SECONDS", "9000")
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.json()["expires_in_seconds"] == 120
    assert store.downloads[0][2] == 120


@pytest.mark.parametrize("raw", ["59", "3601", "abc"])
def test_download_ttl_rejects_out_of_range_values(monkeypatch: pytest.MonkeyPatch, raw: str) -> None:
    monkeypatch.setenv("DOWNLOAD_URL_TTL_SECONDS", raw)
    with pytest.raises(ValueError):
        download_url_ttl_seconds()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("presence", "expected_ref", "expected_name"),
    [
        ("absent", "private/test/audio.m4a", f"Sync {DAY}.m4a"),
        ("unknown", "private/test/audio.m4a", f"Sync {DAY}.m4a"),
        ("separate", "private/test/video-a.mp4", f"Sync {DAY}.mp4"),
    ],
)
async def test_source_choice_matches_the_player(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch,
    presence: str, expected_ref: str, expected_name: str,
) -> None:
    store = _store(monkeypatch)
    meeting_id = await _meeting(api_db_url, title="Sync")
    _inventory(
        monkeypatch, presence, _source("private/test/audio.m4a", "audio/mp4"),
        [_source("private/test/video-legacy.mp4", "video/mp4", None),
         _source("private/test/video-a.mp4", "video/mp4", 120),
         _source("private/test/video-b.mp4", "video/mp4", -5)],
    )
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.status_code == 200
    assert store.downloads == [(expected_ref, expected_name, 300)]


@pytest.mark.asyncio
async def test_separate_video_without_an_aligned_source_has_no_download(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(monkeypatch)
    meeting_id = await _meeting(api_db_url, title="Sync")
    _inventory(
        monkeypatch, "separate", _source("private/test/audio.m4a", "audio/mp4"),
        [_source("private/test/video.mp4", "video/mp4", None)],
    )
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.status_code == 404
    assert store.downloads == []


@pytest.mark.parametrize(
    ("title", "mime", "ref", "expected"),
    [
        ("Weekly sync", "video/webm", "a/b.webm", "Weekly sync.webm"),
        ("recording.webm", "video/webm", "a/b.webm", "recording.webm"),
        ("  ..Plan: Q3?*  ", "video/mp4", "a/b", "Plan Q3.mp4"),
        ("???", "audio/mp4", "a/b", "recording-m1.m4a"),
        (None, "audio/mpeg", "a/b", "recording-m1.mp3"),
        ("CON", "video/webm", "a/b", "_CON.webm"),
        ("x" * 300, "video/webm", "a/b", "x" * 120 + ".webm"),
        ("Line\u00ed\r\nnew\x00", "video/webm", "a/b", "Line\u00ed new.webm"),
        ("Clip", None, "private/x/file.MKV", "Clip.mkv"),
        ("Clip", "application/x-weird", "private/x/file", "Clip.bin"),
    ],
)
def test_media_filename(title: str | None, mime: str | None, ref: str, expected: str) -> None:
    assert media_filename(title, "m1", mime, ref) == expected


def test_media_extension_ignores_mime_parameters() -> None:
    assert media_extension("video/webm; codecs=vp9", "a/b") == "webm"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stored_mime", "sniffed", "presence", "expected_name", "expected_type"),
    [
        # Saved before downloads named the format: no type, or a generic one.
        (None, "audio/webm", "absent", f"Sync {DAY}.webm", "audio/webm"),
        ("application/octet-stream", "audio/ogg", "absent", f"Sync {DAY}.ogg", "audio/ogg"),
        # The bytes win over a stored type that disagrees with them.
        ("audio/webm", "audio/flac", "absent", f"Sync {DAY}.flac", "audio/flac"),
        # A store that cannot read the bytes falls back to the stored type.
        ("audio/mpeg", None, "absent", f"Sync {DAY}.mp3", "audio/mpeg"),
        # A muxed recording is stored as its audio: it downloads as the video it is.
        (None, "video/mp4", "muxed", f"Sync {DAY}.mp4", "video/mp4"),
    ],
)
async def test_extension_and_type_come_from_the_stored_bytes(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch,
    stored_mime: str | None, sniffed: str | None, presence: str,
    expected_name: str, expected_type: str | None,
) -> None:
    store = _store(monkeypatch, sniffed)
    meeting_id = await _meeting(api_db_url, title="Sync")
    _inventory(monkeypatch, presence, _source("recordings/m/r/audio", stored_mime))
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.status_code == 200
    assert response.json()["filename"] == expected_name
    assert store.sniffs == [("recordings/m/r/audio", presence == "muxed")]
    assert store.download_types == [expected_type]


@pytest.mark.asyncio
async def test_missing_stored_recording_has_no_download(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(monkeypatch, "missing")
    meeting_id = await _meeting(api_db_url, title="Sync")
    _inventory(monkeypatch, "absent", _source("recordings/m/r/audio", None))
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    assert response.status_code == 404
    assert "recordings/" not in response.text
    assert store.downloads == []


@pytest.mark.asyncio
async def test_name_falls_back_to_the_day_the_meeting_was_created(
    api_client: AsyncClient, api_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    _store(monkeypatch, "audio/webm")
    meeting_id = await _meeting(api_db_url, title="Sync", recorded_at=None)
    response = await api_client.get(_url(meeting_id), headers=_auth_header())
    today = datetime.now(UTC).astimezone().date().isoformat()
    assert response.json()["filename"] == f"Sync {today}.webm"


@pytest.mark.parametrize(
    ("title", "mime", "expected"),
    [
        ("Weekly sync", "audio/webm", "Weekly sync 2026-11-03.webm"),
        ("Retro 2026-11-03", "audio/webm", "Retro 2026-11-03.webm"),
        (None, "audio/wav", "recording-m1 2026-11-03.wav"),
        ("Call.flac", "audio/flac", "Call 2026-11-03.flac"),
        ("Call", "audio/aac", "Call 2026-11-03.aac"),
        ("Call", "video/ogg", "Call 2026-11-03.ogg"),
        ("Call", "audio/x-matroska", "Call 2026-11-03.mkv"),
    ],
)
def test_media_filename_with_date(title: str | None, mime: str, expected: str) -> None:
    from datetime import date

    assert media_filename(title, "m1", mime, "recordings/m/r/audio", date(2026, 11, 3)) == expected


def test_every_container_the_upload_accepts_has_an_extension() -> None:
    from app.ingestion import upload_limits
    from app.meetings.download_filename import known_media_extension

    containers = [
        value for value in vars(upload_limits).values()
        if isinstance(value, upload_limits.MediaContainer)
    ]
    assert len(containers) == 7
    for container in containers:
        assert known_media_extension(container.audio_type) is not None, container.name
        assert known_media_extension(container.video_type) is not None, container.name
