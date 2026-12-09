"""Moving a transcript paragraph to another speaker (PUT .../speaker-review/revisions/{n}/words).

Runs against a real PostgreSQL like ``test_transcript_word_turns.py``: a throwaway database next to the disposable
one in SAURI_QA_POSTGRES_URL, built with ``alembic upgrade head`` and dropped afterwards. Synthetic content only.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime
from pathlib import Path

import asyncpg  # type: ignore[import-untyped]
import pytest
from alembic.config import Config
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from app.auth.token import create_token
from app.copy.speaker_labels import speaker_label
from app.diarization.carry_over import carry_over_review
from app.diarization.repository import DiarizationRepository
from app.infra.models import (
    Diarization,
    Meeting,
    Speaker,
    SpeakerAssignment,
    SpeechTurn,
    Transcript,
    TranscriptWord,
    WordSpeakerAssignment,
)
from app.summaries.repository import transcript_passages
from app.transcription.repository import replace_transcript_content

BACKEND = Path(__file__).resolve().parents[2]
OWNER = "synthetic-owner"

Factory = async_sessionmaker[AsyncSession]

# Eight words of 250 ms. Words 4-5 were heard as the second voice, the rest as the first.
WORDS = ["Hola", "a", "todos", "esto", "es", "una", "prueba", "sintetica"]
FIRST_VOICE, SECOND_VOICE = "SPEAKER_00", "SPEAKER_01"
VOICE_OF_WORD = [FIRST_VOICE] * 3 + [SECOND_VOICE] * 2 + [FIRST_VOICE] * 3
# Transcript segments (summaries read speakers per segment): words 1-3, 4-5 and 6-8.
SEGMENTS = [(0, 750), (750, 1250), (1250, 2000)]


def _asyncpg_args(url: str) -> dict[str, str | int]:
    parsed = make_url(url)
    args: dict[str, str | int] = {"user": parsed.username or "", "database": parsed.database or ""}
    if parsed.password is not None:
        args["password"] = parsed.password
    if parsed.host is not None:
        args["host"] = parsed.host
    if parsed.port is not None:
        args["port"] = parsed.port
    return args


@pytest.fixture(scope="module")
def migrated_url() -> Iterator[str]:
    url = os.environ.get("SAURI_QA_POSTGRES_URL")
    if not url:
        pytest.skip("requires disposable PostgreSQL URL in SAURI_QA_POSTGRES_URL")
    assert url.startswith("postgresql+asyncpg://") and "sauri_qa" in url
    db_name = f"sauri_qa_correction_{uuid.uuid4().hex}"
    admin_args = _asyncpg_args(url)

    async def admin(sql: str) -> None:
        connection = await asyncpg.connect(**admin_args)
        try:
            await connection.execute(sql)
        finally:
            await connection.close()

    asyncio.run(admin(f'CREATE DATABASE "{db_name}"'))
    target = make_url(url).set(database=db_name).render_as_string(hide_password=False)
    previous = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = target
    try:
        command.upgrade(Config(str(BACKEND / "alembic.ini")), "head")
        yield target
    finally:
        if previous is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = previous
        asyncio.run(admin(f'DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE)'))


@pytest.fixture
async def factory(migrated_url: str, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Factory]:
    monkeypatch.setenv("DATABASE_URL", migrated_url)
    monkeypatch.setenv("APP_ENV", "test")
    engine = create_async_engine(migrated_url, poolclass=NullPool)
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


@pytest.fixture
async def client(factory: Factory) -> AsyncIterator[AsyncClient]:
    from app.main import app

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        yield http


def _headers(user_id: str = OWNER) -> dict[str, str]:
    token = create_token(user_id, f"{user_id}@sauri.local", "Synthetic", True)
    return {"Authorization": f"Bearer {token}"}


async def _seed(factory: Factory) -> tuple[str, str]:
    """A meeting with transcript words and segments; returns (meeting_id, transcript_id)."""
    now = datetime.now(UTC)
    meeting_id, transcript_id = str(uuid.uuid4()), str(uuid.uuid4())
    async with factory() as session, session.begin():
        session.add(Meeting(id=meeting_id, origin="link", process_state="completed", created_by=OWNER, created_at=now))
        await session.flush()
        session.add(Transcript(id=transcript_id, meeting_id=meeting_id, language="es", provider="synthetic",
                               supports_turns=True, created_at=now))
        await session.flush()
        for sequence, word in enumerate(WORDS, start=1):
            session.add(TranscriptWord(id=str(uuid.uuid4()), transcript_id=transcript_id, sequence=sequence,
                                       text=f" {word}", start_ms=(sequence - 1) * 250, end_ms=sequence * 250))
        for sequence, (start_ms, end_ms) in enumerate(SEGMENTS, start=1):
            text = " ".join(WORDS[start_ms // 250:end_ms // 250])
            session.add(SpeechTurn(id=str(uuid.uuid4()), transcript_id=transcript_id, text=text,
                                   start_ms=start_ms, end_ms=end_ms, sequence=sequence))
    return meeting_id, transcript_id


async def _detect(factory: Factory, meeting_id: str, transcript_id: str, voices: list[str]) -> int:
    """Run a synthetic speaker detection as the worker does; returns the revision number."""
    repository = DiarizationRepository(factory)
    async with factory() as session, session.begin():
        attempt = await repository.reserve_next_revision(session, meeting_id, transcript_id)
        attempt.diarization_state = "in_progress"
        revision = attempt.processing_revision
        raw_labels = list(dict.fromkeys(voices))
        speakers = [
            Speaker(id=str(uuid.uuid4()), raw_label=raw, label=f"Speaker {index}", sequence=index)
            for index, raw in enumerate(raw_labels, start=1)
        ]
        by_raw = {speaker.raw_label: speaker.id for speaker in speakers}
        words = (await session.scalars(
            select(TranscriptWord)
            .where(TranscriptWord.transcript_id == transcript_id).order_by(TranscriptWord.sequence)
        )).all()
        segments = (await session.scalars(
            select(SpeechTurn).where(SpeechTurn.transcript_id == transcript_id).order_by(SpeechTurn.sequence)
        )).all()
        assignments = [
            SpeakerAssignment(id=str(uuid.uuid4()), turn_id=segment.id,
                              speaker_id=by_raw[voices[segment.start_ms // 250]], overlap_ms=None)
            for segment in segments
        ]
        word_assignments = [
            WordSpeakerAssignment(word_id=word.id, speaker_id=by_raw[voice], state="assigned")
            for word, voice in zip(words, voices, strict=True)
        ]
        await repository.complete_revision(
            session, meeting_id, revision, "synthetic", speakers, assignments, word_assignments,
        )
        await carry_over_review(session, meeting_id, revision)
    return revision


async def _transcript(client: AsyncClient, meeting_id: str) -> list[dict[str, object]]:
    response = await client.get(f"/api/v1/meetings/{meeting_id}/transcript", headers=_headers())
    assert response.status_code == 200
    return list(response.json()["turns"])


async def _move(
    client: AsyncClient, meeting_id: str, revision: int, first: int, last: int, **target: str,
) -> tuple[int, dict[str, object]]:
    response = await client.put(
        f"/api/v1/meetings/{meeting_id}/speaker-review/revisions/{revision}/words",
        json={"first_word_sequence": first, "last_word_sequence": last, **target}, headers=_headers(),
    )
    return response.status_code, response.json()


async def _segment_speakers(factory: Factory, transcript_id: str) -> list[str]:
    async with factory() as session:
        passages = await transcript_passages(session, transcript_id)
    return [turn.speaker for passage in passages for turn in passage.turns]


async def test_a_paragraph_moves_to_an_existing_speaker(client: AsyncClient, factory: Factory) -> None:
    meeting_id, transcript_id = await _seed(factory)
    revision = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)
    turns = await _transcript(client, meeting_id)
    assert [(t["first_word_sequence"], t["last_word_sequence"], t["corrected"]) for t in turns] == [
        (1, 3, False), (4, 5, False), (6, 8, False),
    ]
    first_speaker = turns[0]["speaker_id"]
    assert isinstance(first_speaker, str)

    status, body = await _move(client, meeting_id, revision, 4, 5, speaker_id=first_speaker)

    assert status == 200
    assert body == {"speaker_id": first_speaker, "created_speaker": False}
    turns = await _transcript(client, meeting_id)
    # The three paragraphs of the same person become one, marked as corrected by hand.
    assert [(t["speaker_id"], t["first_word_sequence"], t["last_word_sequence"], t["corrected"]) for t in turns] == [
        (first_speaker, 1, 8, True),
    ]
    # The next summary reads the corrected speaker for the middle segment too.
    assert await _segment_speakers(factory, transcript_id) == [speaker_label(1, "es")] * 3


async def test_a_paragraph_moves_to_a_new_named_speaker_once(client: AsyncClient, factory: Factory) -> None:
    meeting_id, transcript_id = await _seed(factory)
    revision = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)

    status, body = await _move(client, meeting_id, revision, 6, 8, new_speaker_label=" Ana Example ")
    assert status == 200 and body["created_speaker"] is True
    new_speaker = body["speaker_id"]
    # Repeating the request (a retry) reuses the speaker it created.
    status, again = await _move(client, meeting_id, revision, 6, 8, new_speaker_label="ana example")
    assert status == 200 and again == {"speaker_id": new_speaker, "created_speaker": False}

    turns = await _transcript(client, meeting_id)
    assert [(t["speaker_label"], t["first_word_sequence"], t["corrected"]) for t in turns] == [
        ("Speaker 1", 1, False), ("Speaker 2", 4, False), ("Ana Example", 6, True),
    ]
    diarization = (await client.get(f"/api/v1/meetings/{meeting_id}/diarization", headers=_headers())).json()
    assert diarization["speaker_count"] == 3
    assert [(s["label"], s["sequence"]) for s in diarization["speakers"]][-1] == ("Speaker 3", 3)
    review = (await client.get(f"/api/v1/meetings/{meeting_id}/speaker-review", headers=_headers())).json()
    added = next(item for item in review["items"] if item["speaker_id"] == new_speaker)
    assert (added["disposition"], review["labels_by_speaker_id"][new_speaker]) == ("named", "Ana Example")
    assert (await _segment_speakers(factory, transcript_id))[-1] == speaker_label(3, "es")


async def test_a_name_already_in_the_meeting_reuses_that_speaker(client: AsyncClient, factory: Factory) -> None:
    meeting_id, transcript_id = await _seed(factory)
    revision = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)
    turns = await _transcript(client, meeting_id)

    status, body = await _move(client, meeting_id, revision, 4, 5, new_speaker_label="Speaker 1")

    assert status == 200 and body == {"speaker_id": turns[0]["speaker_id"], "created_speaker": False}


@pytest.mark.parametrize(
    ("first", "last", "target", "expected"),
    [
        (5, 4, {"speaker_id": "self"}, 422),  # range backwards
        (4, 99, {"speaker_id": "self"}, 422),  # past the last word
        (4, 5, {}, 422),  # no target
        (4, 5, {"speaker_id": "self", "new_speaker_label": "Ana"}, 422),  # two targets
        (4, 5, {"new_speaker_label": "   "}, 422),  # blank name
        (4, 5, {"speaker_id": str(uuid.uuid4())}, 404),  # not a speaker of this meeting
    ],
)
async def test_invalid_corrections_change_nothing(
    client: AsyncClient, factory: Factory, first: int, last: int, target: dict[str, str], expected: int,
) -> None:
    meeting_id, transcript_id = await _seed(factory)
    revision = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)
    before = await _transcript(client, meeting_id)
    if target.get("speaker_id") == "self":
        target = {**target, "speaker_id": str(before[0]["speaker_id"])}

    status, _ = await _move(client, meeting_id, revision, first, last, **target)

    assert status == expected
    assert await _transcript(client, meeting_id) == before


async def test_an_older_revision_or_another_owner_is_refused(client: AsyncClient, factory: Factory) -> None:
    meeting_id, transcript_id = await _seed(factory)
    old = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)
    await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)

    status, _ = await _move(client, meeting_id, old, 4, 5, new_speaker_label="Ana")
    assert status == 409
    response = await client.put(
        f"/api/v1/meetings/{meeting_id}/speaker-review/revisions/{old + 1}/words",
        json={"first_word_sequence": 4, "last_word_sequence": 5, "new_speaker_label": "Ana"},
        headers=_headers("someone-else"),
    )
    assert response.status_code == 404


async def test_corrections_survive_a_new_speaker_detection(client: AsyncClient, factory: Factory) -> None:
    meeting_id, transcript_id = await _seed(factory)
    revision = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)
    turns = await _transcript(client, meeting_id)
    await _move(client, meeting_id, revision, 4, 5, speaker_id=str(turns[0]["speaker_id"]))
    await _move(client, meeting_id, revision, 8, 8, new_speaker_label="Ana Example")

    # A new run hears the same two voices with new raw labels and new speaker ids.
    await _detect(factory, meeting_id, transcript_id, ["A" if voice == FIRST_VOICE else "B" for voice in VOICE_OF_WORD])

    turns = await _transcript(client, meeting_id)
    assert [(t["speaker_label"], t["first_word_sequence"], t["last_word_sequence"], t["corrected"]) for t in turns] == [
        ("Speaker 1", 1, 7, True), ("Ana Example", 8, 8, True),
    ]
    async with factory() as session:
        latest = await session.scalar(
            select(Diarization).where(Diarization.meeting_id == meeting_id).order_by(
                Diarization.processing_revision.desc()).limit(1)
        )
        assert latest is not None and latest.speaker_count == 3


async def test_corrections_survive_a_new_transcript(client: AsyncClient, factory: Factory) -> None:
    from app.transcription.asr_engine import TranscriptionSegment, TranscriptionWord

    meeting_id, transcript_id = await _seed(factory)
    revision = await _detect(factory, meeting_id, transcript_id, VOICE_OF_WORD)
    turns = await _transcript(client, meeting_id)
    await _move(client, meeting_id, revision, 4, 5, speaker_id=str(turns[0]["speaker_id"]))

    async with factory() as session, session.begin():
        transcript = await session.get(Transcript, transcript_id)
        assert transcript is not None
        await replace_transcript_content(
            session, transcript, language="es", provider="synthetic", supports_turns=True,
            segments=[TranscriptionSegment(text="nuevo", start_ms=start, end_ms=end) for start, end in SEGMENTS],
            words=[
                TranscriptionWord(text=f" {word}", start_ms=index * 250, end_ms=(index + 1) * 250, probability=None)
                for index, word in enumerate(WORDS)
            ],
            now=datetime.now(UTC),
        )

    turns = await _transcript(client, meeting_id)
    assert [(t["first_word_sequence"], t["last_word_sequence"], t["corrected"]) for t in turns] == [(1, 8, True)]
