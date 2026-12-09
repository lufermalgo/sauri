"""The status API counts every kind of work in flight with the shared SQL."""

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.models import Diarization, Meeting, MeetingProcessingClaim, SummaryRequestOutbox
from app.local.inflight import INFLIGHT_QUERY, count_processing


@pytest.mark.parametrize(
    ("kind", "state", "busy"),
    [
        ("meeting", "recording", True),
        ("meeting", "transcribing", True),
        ("meeting", "completed", False),
        ("meeting", "failed", False),
        ("speakers", "pending", True),
        ("speakers", "in_progress", True),
        ("speakers", "completed", False),
        ("speakers", "failed", False),
        ("summary", "pending", True),
        ("summary", "running", True),
        ("summary", "completed", False),
        ("summary", "failed", False),
        ("claim", "transcription", True),
        ("claim", "diarization", True),
        ("claim", "expired", False),
        ("claim", "summary", False),
    ],
)
async def test_all_guard_predicates(db_session: AsyncSession, kind: str, state: str, busy: bool) -> None:
    now = datetime.now(UTC)
    db_session.add(
        Meeting(
            id="meeting-id",
            origin="manual",
            process_state=state if kind == "meeting" else "completed",
            created_by="owner",
            created_at=now,
        )
    )
    await db_session.flush()
    if kind == "speakers":
        db_session.add(
            Diarization(
                id="diar-id",
                meeting_id="meeting-id",
                transcript_id="transcript-id",
                diarization_state=state,
                created_at=now,
                updated_at=now,
            )
        )
    elif kind == "summary":
        db_session.add(
            SummaryRequestOutbox(
                event_id="event-id",
                meeting_id="meeting-id",
                transcript_id="transcript-id",
                status=state,
                generation=1,
                template_id="template-id",
                template_version=1,
                instructions_snapshot="Synthetic",
                requested_at=now,
            )
        )
    elif kind == "claim":
        db_session.add(
            MeetingProcessingClaim(
                meeting_id="meeting-id",
                claim_kind="transcription" if state == "expired" else state,
                claim_expires_at=now + timedelta(hours=-1 if state == "expired" else 1),
            )
        )
    await db_session.flush()
    assert await count_processing(db_session) == int(busy)
    rows = (await db_session.execute(text(INFLIGHT_QUERY))).all()
    assert bool(rows) is busy
    if busy:
        # Two live signals for one meeting must not inflate the shutdown prompt's count.
        await db_session.execute(text("UPDATE meetings SET process_state = 'transcribing'"))
        assert await count_processing(db_session) == 1
