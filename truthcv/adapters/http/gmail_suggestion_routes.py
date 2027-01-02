"""FastAPI routes for listing, accepting, dismissing, and cleaning up Gmail suggestions."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Path, Query

from truthcv.services import gmail as gmail_service

from .schemas import GmailAcceptRequest, GmailCleanupRequest, GmailDismissRequest

router = APIRouter(prefix="/api/gmail/suggestions")

# Default and maximum page size for the pending-suggestions listing.
DEFAULT_PAGE_LIMIT = 20
MAX_PAGE_LIMIT = 100
# Upper bound on a suggestion id path segment.
MAX_SUGGESTION_ID_LEN = 200


def _guard() -> None:
    """Reuse the exact gate the existing Gmail sync route enforces."""
    from truthcv.adapters.http.guards import require_gmail_tracking_enabled

    require_gmail_tracking_enabled()


@router.get("")
def list_suggestions(
    limit: int = Query(DEFAULT_PAGE_LIMIT, ge=1, le=MAX_PAGE_LIMIT),
    offset: int = Query(0, ge=0),
    view: Literal["pending", "actionable", "other", "applied"] = Query("pending"),
    q: str = Query(""),
) -> dict:
    """One page of suggestions, chronologically newest first, plus counts and last_synced_at."""
    _guard()
    from truthcv.domain.gmailsync import service as gmailsync_service

    return gmailsync_service.list_filtered(view=view, limit=limit, offset=offset, q=q)


@router.post("/dismiss")
def dismiss_suggestions(body: GmailDismissRequest) -> dict:
    """Dismiss the given pending suggestions; report the count and remaining pending."""
    _guard()

    dismissed, pending = gmail_service.dismiss_and_count(body.ids)
    return {"dismissed": dismissed, "pending": pending}


@router.post("/cleanup")
def cleanup_suggestions(body: GmailCleanupRequest) -> dict:
    """Bulk-dismiss pending suggestions matching a cleanup mode ('stale', 'noise', or 'other')."""
    _guard()

    dismissed, counts = gmail_service.cleanup_and_count(body.mode)
    return {"dismissed": dismissed, "pending": counts["pending"], "counts": counts}


@router.post("/{suggestion_id}/accept")
def accept_suggestion(
    suggestion_id: str = Path(..., min_length=1, max_length=MAX_SUGGESTION_ID_LEN),
    body: GmailAcceptRequest | None = None,
) -> dict:
    """Apply one pending suggestion's status (or explicit status override) to its application.

    404 for an unknown id; 409 when it is no longer pending, carries no status
    to apply (without an override), or its application no longer exists.
    """
    _guard()
    from truthcv.domain.gmailsync import service as gmailsync_service

    status_override = body.status if body is not None else None
    try:
        accepted, pending = gmail_service.accept_and_count(
            suggestion_id, status_override=status_override
        )
    except gmailsync_service.SuggestionNotFound:
        raise HTTPException(status_code=404, detail="Email response not found.") from None
    except gmailsync_service.SuggestionNotAcceptable:
        raise HTTPException(status_code=409, detail="This email response can no longer be accepted.") from None
    return {"suggestion": accepted.to_dict(), "pending": pending}
