"""Shared OAuth primitives for Claude, Codex, and Gmail connection auth modules."""

from __future__ import annotations

import base64
import hashlib
import os
import time
from typing import Any

import httpx

from truthcv.infra.secretstore import set_connection

EXPIRY_SKEW_S = 300
INVALID_GRANT = "invalid_grant"


class AuthError(RuntimeError):
    """Login/refresh failed or the connection is absent."""

    def __init__(self, message: str, *, reconnect_required: bool = False) -> None:
        super().__init__(message)
        self.reconnect_required = reconnect_required


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def generate_pkce_state() -> tuple[str, str, str]:
    """Return a fresh ``(verifier, challenge, state)`` triple for S256 PKCE."""
    verifier = b64url(os.urandom(32))
    challenge = b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    state = b64url(os.urandom(32))
    return verifier, challenge, state


def refresh_error_code(resp: httpx.Response) -> str:
    """OAuth ``error`` code from a failed refresh response, or ``""``."""
    try:
        body = resp.json()
    except ValueError:
        return ""
    code = body.get("error") if isinstance(body, dict) else None
    return code if isinstance(code, str) else ""


def store_oauth_record(
    card: str,
    payload: dict[str, Any],
    *,
    old_refresh: str | None = None,
    default_scope: str = "",
    connected_at: float | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build and persist an OAuth record in secretstore under ``card``."""
    now = time.time()
    record: dict[str, Any] = {
        "accessToken": payload["access_token"],
        "refreshToken": payload.get("refresh_token") or old_refresh or "",
        "expiresAt": now + float(payload.get("expires_in", 3600)),
        "scope": payload.get("scope", default_scope),
        "connectedAt": connected_at or now,
        "reauthRequired": False,
    }
    if extra:
        record.update(extra)
    set_connection(card, {"oauth": record, "authMode": "subscription"})
    return record
