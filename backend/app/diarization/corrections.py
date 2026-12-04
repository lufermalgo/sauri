"""Hand corrections of who said a stretch of the transcript.

The person moves a paragraph (a run of transcript words) to another speaker of the meeting, or to a new one. The
correction is written into the active speaker revision's word assignments, marked ``corrected``, and the transcript
segments those words fall in follow, so the transcript, the export and the next summary all see it. A later speaker
run starts from fresh assignments; ``carry_over_corrections`` applies the corrected words again on top of it.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.models import (
    Diarization,
    Meeting,
    Speaker,
    SpeakerAssignment,
    SpeakerReview,
    SpeakerReviewItem,
    SpeechTurn,
    TranscriptWord,
    WordSpeakerAssignment,
)
from app.meetings.speaker_review_state import review_status

MANUAL_RAW_LABEL_PREFIX = "manual-"

Outcome = Literal["applied", "not_found", "conflict_stale_revision", "invalid_request"]


@dataclass(frozen=True)
class CorrectionResult:
    outcome: Outcome
    speaker_id: str | None = None
    created_speaker: bool = False


async def reassign_words(
    session: AsyncSession,
    owner_id: str,
    meeting_id: str,
    revision: int,
    first_word_sequence: int,
    last_word_sequence: int,
    *,
    speaker_id: str | None = None,
    new_speaker_label: str | None = None,
) -> CorrectionResult:
    """Give the words ``first..last`` (transcript order) to one speaker of the active revision.

    ``new_speaker_label`` names the person: a speaker of this revision already called that is reused (so a retry does
    not add a second one), otherwise a new speaker is added with that name.
    """
    meeting = await session.scalar(
        select(Meeting).where(Meeting.id == meeting_id, Meeting.created_by == owner_id).with_for_update(key_share=True)
    )
    if meeting is None:
        return CorrectionResult("not_found")
    # The same fence as a name decision: a revision cannot be published while this runs.
    await session.execute(
        select(Diarization.id).where(Diarization.meeting_id == meeting_id)
        .order_by(Diarization.processing_revision).with_for_update()
    )
    active = await session.scalar(
        select(Diarization).where(Diarization.meeting_id == meeting_id, Diarization.diarization_state == "completed")
        .order_by(Diarization.processing_revision.desc()).limit(1)
    )
    if active is None or active.processing_revision != revision:
        return CorrectionResult("conflict_stale_revision")
    if first_word_sequence > last_word_sequence:
        return CorrectionResult("invalid_request")
    words = (await session.scalars(
        select(TranscriptWord).where(
            TranscriptWord.transcript_id == active.transcript_id,
            TranscriptWord.sequence >= first_word_sequence,
            TranscriptWord.sequence <= last_word_sequence,
        ).order_by(TranscriptWord.sequence)
    )).all()
    if len(words) != last_word_sequence - first_word_sequence + 1:
        return CorrectionResult("invalid_request")

    review = await _review(session, active)
    created = False
    if speaker_id is not None:
        target = await session.scalar(
            select(Speaker).where(Speaker.id == speaker_id, Speaker.diarization_id == active.id)
        )
        if target is None:
            return CorrectionResult("not_found")
    else:
        label = (new_speaker_label or "").strip()
        if not label:
            return CorrectionResult("invalid_request")
        target = await _speaker_named(session, active, review, label)
        if target is None:
            target = await add_speaker(session, active, review, disposition="named", chosen_label=label)
            created = True

    await _assign(session, active.id, [word.id for word in words], target.id)
    await refresh_segment_speakers(session, active.id, active.transcript_id, [(words[0].start_ms, words[-1].end_ms)])
    return CorrectionResult("applied", target.id, created)


async def _review(session: AsyncSession, diarization: Diarization) -> SpeakerReview | None:
    return await session.scalar(
        select(SpeakerReview).where(
            SpeakerReview.meeting_id == diarization.meeting_id,
            SpeakerReview.processing_revision == diarization.processing_revision,
        )
    )


async def _speaker_named(
    session: AsyncSession, diarization: Diarization, review: SpeakerReview | None, label: str
) -> Speaker | None:
    wanted = label.casefold()
    speakers = (await session.scalars(
        select(Speaker).where(Speaker.diarization_id == diarization.id).order_by(Speaker.sequence)
    )).all()
    chosen: dict[str, str | None] = {}
    if review is not None:
        chosen = {
            item.speaker_key: item.chosen_label
            for item in await session.scalars(
                select(SpeakerReviewItem).where(SpeakerReviewItem.review_id == review.id)
            )
        }
    for speaker in speakers:
        if (chosen.get(speaker.id) or speaker.label).strip().casefold() == wanted:
            return speaker
    return None


async def add_speaker(
    session: AsyncSession,
    diarization: Diarization,
    review: SpeakerReview | None,
    *,
    disposition: str | None,
    chosen_label: str | None,
) -> Speaker:
    """A speaker the detection did not find, numbered after the last one, with its review item."""
    last = await session.scalar(
        select(Speaker.sequence).where(Speaker.diarization_id == diarization.id)
        .order_by(Speaker.sequence.desc()).limit(1)
    )
    sequence = (last or 0) + 1
    speaker = Speaker(
        id=str(uuid.uuid4()), diarization_id=diarization.id,
        raw_label=f"{MANUAL_RAW_LABEL_PREFIX}{uuid.uuid4().hex}", label=f"Speaker {sequence}", sequence=sequence,
    )
    session.add(speaker)
    diarization.speaker_count = (diarization.speaker_count or 0) + 1
    if review is not None:
        session.add(SpeakerReviewItem(
            id=str(uuid.uuid4()), review_id=review.id, speaker_key=speaker.id, current_label=speaker.label,
            excerpt_ref=None, disposition=disposition, chosen_label=chosen_label,
            attribution_state="attributed" if disposition else "uncertain", version=1,
        ))
    await session.flush()
    if review is not None:
        dispositions = {
            item.speaker_key: item.disposition
            for item in await session.scalars(select(SpeakerReviewItem).where(SpeakerReviewItem.review_id == review.id))
        }
        review.status = review_status(dispositions)
    return speaker


async def _assign(session: AsyncSession, diarization_id: str, word_ids: Sequence[str], speaker_id: str) -> None:
    existing = {
        row.word_id: row
        for row in await session.scalars(
            select(WordSpeakerAssignment).where(
                WordSpeakerAssignment.diarization_id == diarization_id,
                WordSpeakerAssignment.word_id.in_(word_ids),
            )
        )
    }
    for word_id in word_ids:
        row = existing.get(word_id)
        if row is None:
            session.add(WordSpeakerAssignment(
                diarization_id=diarization_id, word_id=word_id, speaker_id=speaker_id,
                state="assigned", candidates_json=None, corrected=True,
            ))
        else:
            row.speaker_id, row.state, row.candidates_json, row.corrected = speaker_id, "assigned", None, True
    await session.flush()


async def refresh_segment_speakers(
    session: AsyncSession, diarization_id: str, transcript_id: str, spans: Iterable[tuple[int, int]],
) -> None:
    """Give each transcript segment touching ``spans`` the speaker who says most of its words.

    Summaries read speakers per segment, so they follow corrections made per word.
    """
    for start_ms, end_ms in spans:
        segments = (await session.scalars(
            select(SpeechTurn).where(
                SpeechTurn.transcript_id == transcript_id, SpeechTurn.end_ms > start_ms, SpeechTurn.start_ms < end_ms,
            )
        )).all()
        for segment in segments:
            rows = (await session.execute(
                select(TranscriptWord.start_ms, TranscriptWord.end_ms, WordSpeakerAssignment.speaker_id)
                .join(WordSpeakerAssignment, and_(
                    WordSpeakerAssignment.word_id == TranscriptWord.id,
                    WordSpeakerAssignment.diarization_id == diarization_id,
                ))
                .where(
                    TranscriptWord.transcript_id == transcript_id,
                    WordSpeakerAssignment.state == "assigned",
                    WordSpeakerAssignment.speaker_id.is_not(None),
                    (TranscriptWord.start_ms + TranscriptWord.end_ms) >= 2 * segment.start_ms,
                    (TranscriptWord.start_ms + TranscriptWord.end_ms) < 2 * segment.end_ms,
                )
            )).all()
            spoken: dict[str, int] = {}
            for word_start, word_end, owner in rows:
                if owner is None:
                    continue
                spoken[owner] = spoken.get(owner, 0) + max(word_end - word_start, 1)
            if not spoken:
                continue
            speaker_id = max(spoken, key=lambda key: spoken[key])
            assignment = await session.scalar(
                select(SpeakerAssignment).where(
                    SpeakerAssignment.diarization_id == diarization_id, SpeakerAssignment.turn_id == segment.id
                )
            )
            if assignment is None:
                session.add(SpeakerAssignment(
                    id=str(uuid.uuid4()), diarization_id=diarization_id, turn_id=segment.id,
                    speaker_id=speaker_id, overlap_ms=None,
                ))
            else:
                assignment.speaker_id = speaker_id
    await session.flush()


async def carry_over_corrections(
    session: AsyncSession,
    previous: Diarization,
    current: Diarization,
    new_review: SpeakerReview,
    old_items: Mapping[str, SpeakerReviewItem],
    old_to_new: Mapping[str, str],
) -> int:
    """Apply the previous revision's corrected words to the new one; return how many words were carried.

    A corrected word goes to the new speaker matched with its old speaker; when there is none (the person was added
    by hand, or the new run did not find them as one speaker), a speaker is added with the old one's name.
    """
    corrected = (await session.execute(
        select(WordSpeakerAssignment.word_id, WordSpeakerAssignment.speaker_id, TranscriptWord.start_ms,
               TranscriptWord.end_ms, TranscriptWord.sequence)
        .join(TranscriptWord, TranscriptWord.id == WordSpeakerAssignment.word_id)
        .where(WordSpeakerAssignment.diarization_id == previous.id, WordSpeakerAssignment.corrected.is_(True))
        .order_by(TranscriptWord.sequence)
    )).all()
    if not corrected:
        return 0
    targets: dict[str, str] = dict(old_to_new)
    by_target: dict[str, list[str]] = {}
    for word_id, old_speaker, *_ in corrected:
        if old_speaker is None:
            continue
        if old_speaker not in targets:
            old = old_items.get(old_speaker)
            added = await add_speaker(
                session, current, new_review,
                disposition=old.disposition if old is not None else None,
                chosen_label=(old.chosen_label or old.current_label) if old is not None and old.disposition else None,
            )
            targets[old_speaker] = added.id
        by_target.setdefault(targets[old_speaker], []).append(word_id)
    for speaker_id, word_ids in by_target.items():
        await _assign(session, current.id, word_ids, speaker_id)
    await refresh_segment_speakers(
        session, current.id, current.transcript_id, _runs([(row[2], row[3], row[4]) for row in corrected]),
    )
    return sum(len(word_ids) for word_ids in by_target.values())


def _runs(words: Sequence[tuple[int, int, int]]) -> list[tuple[int, int]]:
    """Time spans of consecutive words, from (start_ms, end_ms, sequence) in transcript order."""
    runs: list[tuple[int, int]] = []
    last_sequence: int | None = None
    for start_ms, end_ms, sequence in words:
        if runs and last_sequence is not None and sequence == last_sequence + 1:
            runs[-1] = (runs[-1][0], max(runs[-1][1], end_ms))
        else:
            runs.append((start_ms, end_ms))
        last_sequence = sequence
    return runs
