"""HTTP client for the browser/session-server.js control server, and session close.

Lives in services so the attended-session routes only shape the response; it
raises ``truthcv.services.errors`` types instead of ``HTTPException`` and the global
handler maps them back to the same statuses.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

from truthcv.services import screenings as _screenings
from truthcv.services.errors import Unavailable, UpstreamRefused


def _browser_control_url(path: str) -> str:
    """Build the session-server control URL from env, defaulting port 8932."""
    port = os.environ.get("SESSION_SERVER_PORT", "8932")
    return f"http://browser:{port}{path}"


def forward_to_session_server(path: str, method: str = "GET", body: dict | None = None) -> dict:
    """Forward a request to browser/session-server.js.

    Distinguishes three outcomes the UI must tell apart: a normal answer, a
    refusal the session server made deliberately (4xx/503 — raised as
    UpstreamRefused with its own status so "the agent is applying right now"
    does not read as "the browser is broken"), and the container being
    unreachable (Unavailable, 503).
    """
    token = os.environ.get("AGENT_API_TOKEN", "")
    data = json.dumps(body or {}).encode() if method == "POST" else None
    req = urllib.request.Request(
        _browser_control_url(path),
        method=method,
        headers={"X-Agent-Token": token, "Content-Type": "application/json"},
        data=data,
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        # Forward the session server's own refusal payload. It distinguishes
        # session_open (which carries the already-open session's URL, so the UI
        # can offer to return to it) from agent_running and profile_busy — all
        # three are 409s that call for different words on screen.
        try:
            detail = json.loads(exc.read())
        except (ValueError, OSError):
            detail = {"reason": "refused"}
        raise UpstreamRefused(exc.code, detail) from exc
    except urllib.error.URLError as exc:
        raise Unavailable("Browser service unreachable") from exc


def open_assisted_session(url: str, screening_id: str) -> dict:
    """Register an assisted-apply viewport session without spawning a second Chromium."""
    return forward_to_session_server(
        "/session/assisted",
        method="POST",
        body={"url": url, "screeningId": screening_id},
    )


def resume_assisted_session(action: str = "continue") -> dict:
    """Signal the paused assisted-apply agent to continue or cancel."""
    return forward_to_session_server(
        "/session/assisted/resume",
        method="POST",
        body={"action": action},
    )


def close_session() -> dict:
    """Close the attended session and release the browser.

    Exists so the route only shapes the response. When closing a standalone
    sign-in session, re-arm any login-blocked items whose host matches the
    closed session's URL, so they re-enter the queue for the next run. Assisted
    apply sessions do not clear unrelated host sign-in blockers on close.
    """
    session_data = forward_to_session_server("/session")
    session_url = session_data.get("url", "")
    is_assisted = session_data.get("mode") == "assisted"

    data = forward_to_session_server("/session/close", method="POST")

    signins_cleared = 0
    if not is_assisted and session_url and (data.get("closed", False) or data.get("closing", False)):
        host = _screenings.host_of(session_url)
        if host:
            signins_cleared = _screenings.clear_login_blockers_for_host(host)

    return {
        "closed": data.get("closed", False),
        "closing": data.get("closing", False),
        "reserving": data.get("reserving", False),
        "signins_cleared": signins_cleared,
    }
