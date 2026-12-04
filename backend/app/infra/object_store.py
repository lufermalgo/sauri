"""ObjectStore interface and its factory; recordings live in a local folder (``object_store_fs.py``)."""

from __future__ import annotations

import os
from abc import ABC, abstractmethod
from typing import BinaryIO, Literal

ObjectAvailability = Literal["available", "missing"]


class ObjectStore(ABC):
    """Object storage abstraction.

    Contract:
    - save: persists an object and returns the reference key.
    - get: retrieves the content of an object by reference.
    - delete: deletes an object by reference.
    - temporary_read_url: generates a pre-signed read URL with a TTL.
    - temporary_download_url: the same, forcing a download under a given file name.
    - media_content_type: the object's real content type, from its bytes, when the store can read them.
    """

    @abstractmethod
    async def save(
        self,
        key: str,
        content: bytes,
        content_type: str = "application/octet-stream",
    ) -> str:
        """Stores an object and returns the reference key."""
        ...

    async def save_stream(
        self,
        key: str,
        content: BinaryIO,
        content_type: str = "application/octet-stream",
    ) -> str:
        """Stores a seekable file object without requiring the adapter to hold it in memory.

        Adapters able to stream (the filesystem store) override this. The fallback reads the whole
        file, so it suits only stores of small objects, such as test doubles.
        """
        content.seek(0)
        return await self.save(key, content.read(), content_type)

    @abstractmethod
    async def get(self, reference: str) -> bytes:
        """Retrieves the content of a stored object."""
        ...

    async def get_bounded(
        self,
        reference: str,
        max_bytes: int,
        deadline_monotonic: float,
    ) -> bytes:
        """Read at most ``max_bytes`` plus one rejection sentinel byte.

        Stores that cannot enforce a bounded read must fail closed; callers must
        never fall back to :meth:`get` for security-sensitive bounded media.
        """
        raise NotImplementedError("bounded reads are not supported by this object store")

    async def inspect(self, reference: str) -> ObjectAvailability:
        """Check the exact object without downloading it; unknown failures must propagate."""
        raise NotImplementedError("object availability inspection is not supported")

    @abstractmethod
    async def delete(self, reference: str) -> None:
        """Deletes an object from the store."""
        ...

    @abstractmethod
    async def temporary_read_url(
        self,
        reference: str,
        ttl_seconds: int = 3600,
    ) -> str:
        """Generates a temporary pre-signed URL for reading the object."""
        ...

    async def media_content_type(self, reference: str, *, video: bool = False) -> str | None:
        """The stored object's real content type, read from its bytes; None when the store cannot tell.

        ``video`` asks for the container's video type (a muxed recording is stored as its audio).
        Raises ``FileNotFoundError`` when the object is missing.
        """
        return None

    async def temporary_download_url(
        self,
        reference: str,
        filename: str,
        ttl_seconds: int = 300,
        content_type: str | None = None,
    ) -> str:
        """Pre-signed read URL that makes the browser save the object as ``filename``.

        ``content_type`` overrides the type the store would derive for the response.
        """
        raise NotImplementedError("attachment download links are not supported by this object store")


def create_object_store() -> ObjectStore:
    """Creates the object store: a folder on disk, the only kind.

    Reads OBJECT_STORE_KIND (``filesystem``, the default and only accepted value) and
    SAURI_RECORDINGS_DIR, the root of the stored objects.
    """
    kind = os.environ.get("OBJECT_STORE_KIND", "filesystem")
    if kind != "filesystem":
        raise ValueError("Unsupported OBJECT_STORE_KIND")
    from pathlib import Path

    from app.infra.object_store_fs import FilesystemObjectStore

    return FilesystemObjectStore(Path(os.environ["SAURI_RECORDINGS_DIR"]))
