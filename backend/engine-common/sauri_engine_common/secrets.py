"""Host secret store for provider keys: macOS Keychain, the Linux desktop keyring, or private files.

Keys are only ever read by native host processes. Every failure is an exception that carries a
class code and never a key, an origin or a path.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Protocol

from sauri_engine_common.portable import is_link, make_private, make_private_dir, open_nofollow

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    class _Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    _crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _crypt32.CryptProtectData.restype = wintypes.BOOL
    _crypt32.CryptUnprotectData.restype = wintypes.BOOL
    _kernel32.LocalFree.restype = wintypes.HLOCAL
    _kernel32.LocalFree.argtypes = (wintypes.HLOCAL,)

SECURITY_BINARY: Final = "/usr/bin/security"
SECRET_TOOL: Final = "secret-tool"
# The attribute pair that marks Sauri's items in the Secret Service (GNOME Keyring, KWallet).
SECRET_SERVICE_APPLICATION: Final = "sauri"
KEYCHAIN_SERVICE: Final = "sauri"
REF_PATTERN: Final = re.compile(r"[A-Za-z0-9._/-]{1,200}")
_SERVICE_PATTERN: Final = re.compile(r"[A-Za-z0-9._-]{1,100}")
_KEY_HINT_MIN_LENGTH: Final = 12
_KEYCHAIN_TIMEOUT_S: Final = 10.0
# ``security -i`` truncates a command line at 4096 bytes (measured on macOS: a 2900-character key is stored
# intact, 3000 is cut). Longer secrets are refused up front instead of being stored corrupted.
MAX_KEYCHAIN_COMMAND_CHARS: Final = 4000


class SecretError(Exception):
    """Base error: ``str(error)`` is the class code only."""

    code = "secret_error"

    def __init__(self) -> None:
        super().__init__(self.code)


class SecretUnavailableError(SecretError):
    """The secret is missing or the store cannot be read or written."""

    code = "secret_unavailable"


SecretUnavailable = SecretUnavailableError  # name used by design.md


class KeyringUnavailableError(SecretUnavailableError):
    """Linux has no desktop keyring answering: provider keys are refused, never written to plain files."""

    code = "keyring_unavailable"


class InvalidSecretRefError(SecretError):
    code = "invalid_secret_ref"


class InvalidSecretError(SecretError):
    code = "invalid_secret"


class SecretTooLargeError(InvalidSecretError):
    """The secret does not fit the Keychain command line; use the file store for larger records."""

    code = "secret_too_large"


@dataclass(frozen=True, repr=False)
class SecretRecord:
    """A provider key bound to the origin (``scheme://host[:port]``) it was issued for."""

    key: str
    origin: str

    def __repr__(self) -> str:
        return f"SecretRecord(key=***, origin={self.origin!r})"


def key_hint(key: str) -> str | None:
    """Last four characters, only when the key is long enough that they reveal little."""
    return key[-4:] if len(key) >= _KEY_HINT_MIN_LENGTH else None


def validate_ref(ref: str) -> str:
    if not isinstance(ref, str) or REF_PATTERN.fullmatch(ref) is None:
        raise InvalidSecretRefError
    return ref


def _validate_record(record: SecretRecord) -> None:
    if not record.key or not record.origin:
        raise InvalidSecretError


def _serialize(record: SecretRecord) -> str:
    return json.dumps({"key": record.key, "origin": record.origin}, separators=(",", ":"))


def _deserialize(text: str) -> SecretRecord:
    try:
        data = json.loads(text)
        key, origin = data["key"], data["origin"]
    except (ValueError, KeyError, TypeError):
        raise SecretUnavailableError from None
    if not isinstance(key, str) or not isinstance(origin, str) or not key or not origin:
        raise SecretUnavailableError
    return SecretRecord(key=key, origin=origin)


class SecretStore(Protocol):
    name: str

    def put(self, ref: str, record: SecretRecord) -> None: ...

    def get(self, ref: str) -> SecretRecord: ...

    def delete(self, ref: str) -> None: ...


def _default_root() -> Path:
    """``SAURI_SECRETS_DIR`` (the desktop app points it inside its own data folder), else ``~/.config/sauri``."""
    configured = os.environ.get("SAURI_SECRETS_DIR", "").strip()
    return Path(configured) if configured else Path.home() / ".config" / "sauri" / "secrets"


class FileSecretStore:
    """One 0600 file per secret in a 0700 folder; writes are atomic replacements."""

    name = "file"

    def __init__(self, root: Path | None = None) -> None:
        self.root = root if root is not None else _default_root()

    def _seal(self, payload: bytes) -> bytes:
        return payload

    def _unseal(self, stored: bytes) -> bytes:
        return stored

    def _path(self, ref: str) -> Path:
        return self.root / hashlib.sha256(validate_ref(ref).encode()).hexdigest()

    def _ensure_root(self) -> None:
        try:
            self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
            if is_link(self.root) or not self.root.is_dir():
                raise SecretUnavailableError
            make_private_dir(self.root)
        except OSError:
            raise SecretUnavailableError from None

    def put(self, ref: str, record: SecretRecord) -> None:
        path = self._path(ref)
        _validate_record(record)
        self._ensure_root()
        payload = self._seal(_serialize(record).encode())
        try:
            fd, tmp_name = tempfile.mkstemp(dir=self.root, prefix=".tmp-")
        except OSError:
            raise SecretUnavailableError from None
        try:
            with os.fdopen(fd, "wb") as handle:
                make_private(handle.fileno())
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, path)
        except OSError:
            Path(tmp_name).unlink(missing_ok=True)
            raise SecretUnavailableError from None

    def get(self, ref: str) -> SecretRecord:
        path = self._path(ref)
        try:
            fd = open_nofollow(path, os.O_RDONLY)
        except OSError:
            raise SecretUnavailableError from None
        try:
            with os.fdopen(fd, "rb") as handle:
                text = self._unseal(handle.read()).decode()
        except (OSError, UnicodeError):
            raise SecretUnavailableError from None
        return _deserialize(text)

    def delete(self, ref: str) -> None:
        path = self._path(ref)
        try:
            path.unlink(missing_ok=True)
        except OSError:
            raise SecretUnavailableError from None


class DpapiSecretStore(FileSecretStore):
    """Windows: the file store with every record encrypted by DPAPI for the signed-in user (design D11).

    No size limit (the Credential Manager caps a secret near 2.5 KB); a copied file opens for no other user
    and no other program, since a fixed entropy value ties each record to this store.
    """

    name = "dpapi"
    ENTROPY: Final = b"sauri-secret-store-v1"

    def _seal(self, payload: bytes) -> bytes:
        return _dpapi(payload, protect=True)

    def _unseal(self, stored: bytes) -> bytes:
        return _dpapi(stored, protect=False)


if sys.platform == "win32":

    def _dpapi(data: bytes, *, protect: bool) -> bytes:
        source_buffer = ctypes.create_string_buffer(data, len(data))
        entropy_buffer = ctypes.create_string_buffer(DpapiSecretStore.ENTROPY, len(DpapiSecretStore.ENTROPY))
        source = _Blob(len(data), ctypes.cast(source_buffer, ctypes.POINTER(ctypes.c_char)))
        entropy = _Blob(len(DpapiSecretStore.ENTROPY), ctypes.cast(entropy_buffer, ctypes.POINTER(ctypes.c_char)))
        out = _Blob()
        call = _crypt32.CryptProtectData if protect else _crypt32.CryptUnprotectData
        ui_forbidden = 0x1
        if not call(ctypes.byref(source), None, ctypes.byref(entropy), None, None, ui_forbidden, ctypes.byref(out)):
            raise SecretUnavailableError
        try:
            return ctypes.string_at(out.pbData, out.cbData)
        finally:
            _kernel32.LocalFree(ctypes.cast(out.pbData, wintypes.HLOCAL))

else:

    def _dpapi(data: bytes, *, protect: bool) -> bytes:
        raise SecretUnavailableError  # DPAPI exists only on Windows


class KeychainSecretStore:
    """Generic passwords in the login keychain, always through ``/usr/bin/security``.

    ``put`` sends the command through standard input (``security -i``) so the key never appears in
    ``argv`` or ``ps``. The stored value is base64url(JSON), which needs no quoting in that command
    language and survives ``find-generic-password -w`` unchanged.
    """

    name = "keychain"

    def __init__(
        self,
        service: str = KEYCHAIN_SERVICE,
        binary: str = SECURITY_BINARY,
        timeout_s: float = _KEYCHAIN_TIMEOUT_S,
    ) -> None:
        if _SERVICE_PATTERN.fullmatch(service) is None:
            raise InvalidSecretRefError
        self.service = service
        self.binary = binary
        self.timeout_s = timeout_s

    def _run(self, args: list[str], stdin: str | None = None) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                [self.binary, *args],
                input=stdin,
                capture_output=True,
                text=True,
                timeout=self.timeout_s,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            raise SecretUnavailableError from None

    def put(self, ref: str, record: SecretRecord) -> None:
        validate_ref(ref)
        _validate_record(record)
        payload = base64.urlsafe_b64encode(_serialize(record).encode()).decode().rstrip("=")
        command = f"add-generic-password -U -s {self.service} -a {ref} -w {payload}\n"
        if len(command) > MAX_KEYCHAIN_COMMAND_CHARS:
            raise SecretTooLargeError
        self._run(["-i"], stdin=command)
        # Interactive mode reports errors on its output but may still exit 0: confirm by reading back.
        if self.get(ref) != record:
            raise SecretUnavailableError

    def get(self, ref: str) -> SecretRecord:
        validate_ref(ref)
        result = self._run(["find-generic-password", "-s", self.service, "-a", ref, "-w"])
        if result.returncode != 0:
            raise SecretUnavailableError
        encoded = result.stdout.strip()
        try:
            text = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode()
        except (binascii.Error, ValueError):
            raise SecretUnavailableError from None
        return _deserialize(text)

    def delete(self, ref: str) -> None:
        validate_ref(ref)
        result = self._run(["delete-generic-password", "-s", self.service, "-a", ref])
        # 44 = item not found: deleting a missing secret is a no-op.
        if result.returncode not in (0, 44):
            raise SecretUnavailableError


class SecretServiceStore:
    """Items in the desktop keyring (Secret Service: GNOME Keyring, KWallet) through ``secret-tool`` (libsecret).

    ``store`` reads the secret from standard input, so the key never appears in ``argv`` or ``ps``. Each item is
    found by the attributes ``application=sauri`` and ``ref=<ref>``; its value is the same JSON record as the file
    store's.
    """

    name = "secret-service"

    def __init__(self, binary: str = SECRET_TOOL, timeout_s: float = _KEYCHAIN_TIMEOUT_S) -> None:
        self.binary = binary
        self.timeout_s = timeout_s

    def _run(self, args: list[str], stdin: str | None = None) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                [self.binary, *args], input=stdin, capture_output=True, text=True,
                timeout=self.timeout_s, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            raise SecretUnavailableError from None

    @staticmethod
    def _attributes(ref: str) -> list[str]:
        return ["application", SECRET_SERVICE_APPLICATION, "ref", validate_ref(ref)]

    def put(self, ref: str, record: SecretRecord) -> None:
        attributes = self._attributes(ref)
        _validate_record(record)
        result = self._run(["store", "--label=Sauri provider key", *attributes], stdin=_serialize(record))
        if result.returncode != 0:
            raise SecretUnavailableError
        if self.get(ref) != record:
            raise SecretUnavailableError

    def get(self, ref: str) -> SecretRecord:
        result = self._run(["lookup", *self._attributes(ref)])
        if result.returncode != 0 or not result.stdout:
            raise SecretUnavailableError
        return _deserialize(result.stdout)

    def delete(self, ref: str) -> None:
        result = self._run(["clear", *self._attributes(ref)])
        # secret-tool exits 1 when nothing matched as well: only a message on stderr means it failed.
        if result.returncode != 0 and result.stderr.strip():
            raise SecretUnavailableError


class NoKeyringSecretStore:
    """Linux without a desktop keyring: nothing is stored, so nothing can leak from a plain file (Req. 10.3)."""

    name = "none"

    def put(self, ref: str, record: SecretRecord) -> None:
        validate_ref(ref)
        raise KeyringUnavailableError

    def get(self, ref: str) -> SecretRecord:
        validate_ref(ref)
        raise KeyringUnavailableError

    def delete(self, ref: str) -> None:
        validate_ref(ref)


def _secret_service_responds(binary: str) -> bool:
    """A lookup that finds nothing exits 1 quietly; without a keyring on the session bus it complains on stderr."""
    try:
        result = subprocess.run(
            [binary, "lookup", "application", SECRET_SERVICE_APPLICATION, "ref", "keyring-probe"],
            capture_output=True, text=True, timeout=5, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode in (0, 1) and not result.stderr.strip()


def _keychain_responds() -> bool:
    try:
        result = subprocess.run(
            [SECURITY_BINARY, "default-keychain"], capture_output=True, timeout=5, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def default_secret_store() -> SecretStore:
    """Keychain on macOS when it answers; DPAPI on Windows; the desktop keyring on Linux, or none at all; else
    private files.

    ``SAURI_SECRET_STORE=keychain|dpapi|secret-service|file`` forces one backend so every host process agrees.
    """
    forced = os.environ.get("SAURI_SECRET_STORE", "auto")
    if forced == "file":
        return FileSecretStore()
    if forced == "keychain":
        return KeychainSecretStore()
    if forced == "secret-service":
        return SecretServiceStore()
    if forced == "dpapi" or (forced == "auto" and sys.platform == "win32"):
        return DpapiSecretStore()
    if sys.platform == "darwin" and Path(SECURITY_BINARY).exists() and _keychain_responds():
        return KeychainSecretStore()
    if sys.platform.startswith("linux"):
        binary = shutil.which(SECRET_TOOL)
        if binary and _secret_service_responds(binary):
            return SecretServiceStore(binary=binary)
        return NoKeyringSecretStore()
    return FileSecretStore()
