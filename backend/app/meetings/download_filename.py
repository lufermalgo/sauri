"""File names for the recording download link (mirrors the portal's title-to-filename rules)."""

from __future__ import annotations

import re
import unicodedata
from datetime import date
from pathlib import PurePosixPath

MAX_BASE_LENGTH = 120
GENERIC_EXTENSION = "bin"

# Characters invalid on Windows, macOS or Linux file systems, plus control characters.
_INVALID_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f-\x9f]')
_MEDIA_EXTENSION = re.compile(
    r"\.(webm|mp4|m4a|mp3|wav|mov|mkv|ogg|opus|flac|aac)$", re.IGNORECASE
)
_RESERVED_WINDOWS_NAME = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.IGNORECASE)
_EDGE_NOISE = re.compile(r"^[\s.]+|[\s.]+$")

# Every type the object store derives from a recording's bytes (upload_limits.detect_container)
# has an extension here, so a stored recording always downloads as a file the upload accepts.
_EXTENSION_BY_MIME = {
    "video/webm": "webm", "video/mp4": "mp4", "video/quicktime": "mov", "video/x-matroska": "mkv",
    "audio/webm": "webm", "audio/x-matroska": "mkv", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
    "audio/m4a": "m4a", "audio/aac": "aac", "audio/x-aac": "aac", "audio/mpeg": "mp3",
    "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
    "audio/ogg": "ogg", "video/ogg": "ogg", "application/ogg": "ogg", "audio/opus": "opus",
    "audio/flac": "flac", "audio/x-flac": "flac",
}  # fmt: skip


def known_media_extension(mime_type: str | None) -> str | None:
    """The extension for a media type, ignoring parameters; None for a generic or unknown type."""
    return _EXTENSION_BY_MIME.get((mime_type or "").split(";")[0].strip().lower())


def media_extension(mime_type: str | None, object_ref: str) -> str:
    """Extension from the mime type, else from the stored object's name, else a generic one."""
    extension = known_media_extension(mime_type)
    if extension is not None:
        return extension
    suffix = PurePosixPath(object_ref).suffix.lstrip(".").lower()
    if re.fullmatch(r"[a-z0-9]{2,5}", suffix):
        return suffix
    return GENERIC_EXTENSION


def media_filename(
    title: str | None,
    meeting_id: str,
    mime_type: str | None,
    object_ref: str,
    recorded_on: date | None = None,
) -> str:
    """``<title> <YYYY-MM-DD>.<ext>`` with a title safe on every file system; id-based when unusable.

    The date is left out when the title already carries it.
    """
    extension = media_extension(mime_type, object_ref)
    base = _clean_title(title) or f"recording-{meeting_id}"
    if recorded_on is not None and recorded_on.isoformat() not in base:
        base = f"{base} {recorded_on.isoformat()}"
    return f"{base}.{extension}"


def _clean_title(title: str | None) -> str | None:
    if not title:
        return None
    spaced = " ".join(_INVALID_CHARS.sub(" ", unicodedata.normalize("NFC", title)).split())
    base = _EDGE_NOISE.sub("", _MEDIA_EXTENSION.sub("", spaced))
    base = _EDGE_NOISE.sub("", base[:MAX_BASE_LENGTH])  # slicing a str never splits a code point
    if not base:
        return None
    if _RESERVED_WINDOWS_NAME.match(base.split(".")[0].strip()):
        base = f"_{base}"
    return base
