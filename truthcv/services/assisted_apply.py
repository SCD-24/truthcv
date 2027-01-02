"""Assisted Apply workflow: coordinate browser handoff session and targeted run.

Opens an assisted session on ``browser/session-server.js`` (no second Chromium
spawned; the live noVNC viewport attaches to ``@playwright/mcp``'s Xvfb
display) and launches a single-posting assisted run via ``agent/supervisor.js``.
Rolls back the assisted session if the supervisor refuses or cannot be reached.
"""

from __future__ import annotations

import logging

from truthcv.domain.screening import store as screening_store
from truthcv.services import browser as browser_service
from truthcv.services import screenings as screenings_service
from truthcv.services import supervisor as supervisor_service
from truthcv.services.errors import BadRequest, Conflict, NotFound, ServiceError

logger = logging.getLogger(__name__)


def _rollback_assisted_session() -> None:
    """Best-effort close of the assisted session if supervisor launch fails."""
    try:
        browser_service.forward_to_session_server("/session/close", method="POST")
    except ServiceError as exc:
        logger.warning("assisted-apply rollback close failed: %s", exc)


def start_assisted_apply(screening_id: str) -> dict:
    """Launch an assisted-apply run for one approved screening.

    Clears any prior holding apply blocker so the targeted item is immediately
    claimable, opens the assisted noVNC session, and triggers ``supervisor.js``
    ``POST /assisted-apply`` with ``screeningId``.
    """
    screening = screening_store.get(screening_id)
    if screening is None:
        raise NotFound("Screening not found.")
    if screening.approval != "approved":
        raise Conflict("Only approved screenings can start assisted apply.")
    if screenings_service.host_of(screening.url) == "":
        raise BadRequest("An http(s) posting URL is required for assisted apply.")

    if screening.apply_blocker or screening.apply_error:
        screening_store.clear_apply_failure(screening_id)

    session_data = browser_service.open_assisted_session(screening.url, screening_id)
    try:
        supervisor_service.forward_to_supervisor(
            "/assisted-apply",
            method="POST",
            body={"screeningId": screening_id},
        )
    except Exception:
        _rollback_assisted_session()
        raise

    return {
        "started": True,
        "screening_id": screening_id,
        "url": screening.url,
        "session": session_data,
    }


def resume_assisted_apply(action: str = "continue") -> dict:
    """Signal a paused assisted-apply session to continue or cancel.

    On ``cancel``, also best-effort cancels any active assisted run in
    ``supervisor.js`` so cancelling while the agent is still filling stops the
    worker instead of letting it submit unobserved.
    """
    session_data = browser_service.resume_assisted_session(action)
    if action == "cancel":
        try:
            supervisor_service.forward_to_supervisor("/assisted-apply/cancel", method="POST")
        except ServiceError as exc:
            logger.warning("assisted-apply cancel forward failed: %s", exc)
    return session_data
