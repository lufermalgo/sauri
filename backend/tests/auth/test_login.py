"""POST /api/v1/auth/login (chrome-side-panel, Tarea 13.9).

Validates: Requirements 13.2, 13.3
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.auth.passwords import hash_password
from app.auth.seed import seed_users
from app.auth.token import decode_token
from app.infra.models import User


@pytest.mark.asyncio
async def test_login_valid_credentials_issues_jwt(
    api_client: AsyncClient,
    api_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with api_session_factory() as session, session.begin():
        session.add(
            User(
                id=str(uuid.uuid4()),
                email="valid@example.com",
                name="Valid",
                password_hash=hash_password("correct-password"),
                is_sales=True,
                created_at=datetime.now(UTC),
            )
        )

    resp = await api_client.post(
        "/api/v1/auth/login",
        json={"email": "valid@example.com", "password": "correct-password"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["token_type"] == "bearer"
    assert body["expires_in"] > 0
    payload = decode_token(body["access_token"])
    assert payload["email"] == "valid@example.com"
    assert payload["is_sales"] is True


@pytest.mark.asyncio
async def test_login_invalid_credentials_returns_401(
    api_client: AsyncClient,
    api_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with api_session_factory() as session, session.begin():
        session.add(
            User(
                id=str(uuid.uuid4()),
                email="valid2@example.com",
                name="Valid2",
                password_hash=hash_password("correct-password"),
                is_sales=True,
                created_at=datetime.now(UTC),
            )
        )

    resp = await api_client.post(
        "/api/v1/auth/login",
        json={"email": "valid2@example.com", "password": "incorrect-password"},
    )
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_login_nonexistent_user_returns_401(api_client: AsyncClient) -> None:
    resp = await api_client.post(
        "/api/v1/auth/login",
        json={"email": "no-existe@example.com", "password": "cualquiera"},
    )
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_seed_users_is_idempotent(
    api_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with api_session_factory() as session:
        async with session.begin():
            created1 = await seed_users(session, "synthetic-test-password-0001")
        assert [user.email for user in created1] == ["admin@sauri.local"]

    async with api_session_factory() as session:
        async with session.begin():
            created2 = await seed_users(session, "synthetic-test-password-0002")
        assert len(created2) == 0
