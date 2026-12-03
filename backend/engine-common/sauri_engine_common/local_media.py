"""Resolve recording keys without allowing access outside the configured root."""

from pathlib import Path


class InvalidMediaPathError(ValueError):
    """The reference is not a confined local object key."""


def local_media_path(root: Path, key: str) -> Path:
    if (
        not key or "\0" in key or "\\" in key or Path(key).is_absolute()
        or any(part in {"", ".", ".."} for part in key.split("/"))
    ):
        raise InvalidMediaPathError("invalid_media_path")
    try:
        base = _plain(root.expanduser().resolve())
        # The folder, not the file another writer may be replacing; a link as the last part is still followed.
        candidate = base / key
        path = _plain(candidate.parent.resolve()) / candidate.name
        if path.is_symlink():
            path = _plain(path.resolve())
    except (OSError, ValueError, RuntimeError) as exc:
        raise InvalidMediaPathError("invalid_media_path") from exc
    if not path.is_relative_to(base) or path == base:
        raise InvalidMediaPathError("invalid_media_path")
    return path


def _plain(path: Path) -> Path:
    """The path without Windows' \\\\?\\ prefix. CPython's realpath keeps it when the folders change while it
    resolves them (concurrent saves creating the same folders), and the path then looks outside the root."""
    text = str(path)
    if text.startswith("\\\\?\\UNC\\"):
        return Path("\\\\" + text[8:])
    if text.startswith("\\\\?\\"):
        return Path(text[4:])
    return path
