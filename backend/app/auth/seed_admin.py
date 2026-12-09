"""Create the single administrator account at bring-up.

Usage: ``python -m app.auth.seed_admin [--reset-password]``

The password is read only from the file named by ``SAURI_ADMIN_PASSWORD_FILE``
(default ``/run/secrets/sauri_admin_password``). It is never printed, logged
or returned. Output is limited to status words and counts.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from collections.abc import Sequence
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.passwords import hash_password
from app.auth.refresh import revoke_user_tokens
from app.auth.seed import ADMIN_EMAIL, seed_users
from app.infra.database import create_engine, create_session_factory
from app.infra.models import User

DEFAULT_PASSWORD_FILE = "/run/secrets/sauri_admin_password"
MIN_PASSWORD_LENGTH = 20

class AdminPasswordError(Exception):
    """The admin password file is unusable. Messages never contain the value."""


def read_admin_password() -> str:
    path = Path(os.environ.get("SAURI_ADMIN_PASSWORD_FILE", DEFAULT_PASSWORD_FILE))
    try:
        password = path.read_text(encoding="utf-8").strip()
    except FileNotFoundError as error:
        raise AdminPasswordError(f"Admin password file not found: {path}") from error
    except OSError as error:
        raise AdminPasswordError(f"Admin password file is not readable: {path}") from error
    if len(password) < MIN_PASSWORD_LENGTH:
        raise AdminPasswordError(
            f"Admin password file must contain at least {MIN_PASSWORD_LENGTH} characters: {path}"
        )
    return password


async def ensure_admin(session: AsyncSession, password: str, *, reset_password: bool) -> tuple[User, str]:
    """Creates the admin if missing; an existing admin keeps its password unless reset."""
    created = await seed_users(session, password)
    if created:
        return created[0], "created"
    admin = (await session.execute(select(User).where(User.email == ADMIN_EMAIL))).scalar_one()
    if reset_password:
        admin.password_hash = hash_password(password)
        admin.token_version += 1  # A reset signs the account out everywhere.
        await revoke_user_tokens(session, admin.id)
        await session.flush()
        return admin, "password reset"
    return admin, "unchanged"


async def run(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.auth.seed_admin")
    parser.add_argument("--reset-password", action="store_true", help="replace an existing admin password")
    args = parser.parse_args(argv)
    try:
        password = read_admin_password()
    except AdminPasswordError as error:
        print(str(error), file=sys.stderr)
        return 2

    engine = create_engine()
    try:
        async with create_session_factory(engine)() as session, session.begin():
            _admin, status = await ensure_admin(session, password, reset_password=args.reset_password)
    finally:
        await engine.dispose()

    print(f"Administrator account: {status}")
    return 0


def main() -> None:
    sys.exit(asyncio.run(run()))


if __name__ == "__main__":
    main()
