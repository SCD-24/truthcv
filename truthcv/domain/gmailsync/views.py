"""Chronological sorting, enrichment, filtering, and bulk cleanup for Gmail suggestions."""

from __future__ import annotations

import html
from collections.abc import Iterable
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from truthcv.domain.applications.store import load_all as load_all_applications

from .matcher import is_noise_sender, is_shared_platform_evidence
from .model import GmailSuggestion
from .store import dismiss_suggestions, load_suggestions, load_sync_state

CLOSED_STATUSES = frozenset({"Interviewing", "Offer", "Rejected"})
VALID_VIEWS = frozenset({"pending", "actionable", "other", "applied"})
VALID_CLEANUP_MODES = frozenset({"stale", "noise", "other"})


def parse_date_timestamp(raw: str) -> float:
    """Parse an RFC-2822 or ISO-8601 date string into UTC epoch seconds (0.0 on failure)."""
    text = (raw or "").strip()
    if not text:
        return 0.0
    try:
        dt = parsedate_to_datetime(text)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
    except (TypeError, ValueError, OverflowError):
        pass
    try:
        iso = text[:-1] + "+00:00" if text.endswith("Z") else text
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except (TypeError, ValueError, OverflowError):
        return 0.0


def sort_newest_first(items: Iterable[GmailSuggestion]) -> list[GmailSuggestion]:
    """Order suggestions chronologically newest-first using parsed UTC timestamps."""
    return sorted(items, key=lambda item: (parse_date_timestamp(item.date), item.date), reverse=True)


def is_stale_suggestion(item: GmailSuggestion, app_status: str | None) -> bool:
    """True when the matched application is deleted, closed, or already at suggested_status."""
    if app_status is None:
        return True
    if app_status in CLOSED_STATUSES:
        return True
    if item.suggested_status and app_status.strip().lower() == item.suggested_status.strip().lower():
        return True
    return False


def is_noise_suggestion(item: GmailSuggestion) -> bool:
    """True when a suggestion looks like automated job-board alert noise."""
    if is_noise_sender(item.sender_email or item.sender, item.subject):
        return True
    if not item.suggested_status and is_shared_platform_evidence(item.match_evidence):
        return True
    return False


def _app_status_map() -> dict[str, str]:
    return {app.id: app.status for app in load_all_applications()}


def _compute_counts(
    all_items: list[GmailSuggestion], app_statuses: dict[str, str]
) -> dict[str, int]:
    pending = 0
    actionable = 0
    other = 0
    stale = 0
    noise = 0
    applied = 0
    for item in all_items:
        if item.state == "applied":
            applied += 1
        elif item.state == "pending":
            pending += 1
            if item.suggested_status:
                actionable += 1
            else:
                other += 1
            status = app_statuses.get(item.application_id) if item.application_id else None
            if is_stale_suggestion(item, status):
                stale += 1
            if is_noise_suggestion(item):
                noise += 1
    return {
        "pending": pending,
        "actionable": actionable,
        "other": other,
        "stale": stale,
        "noise": noise,
        "applied": applied,
    }


def enrich_suggestion(item: GmailSuggestion, app_status: str | None) -> dict:
    """Serialize one suggestion with unescaped snippet, current app status, and hygiene flags."""
    data = item.to_dict()
    data["snippet"] = html.unescape(item.snippet or "")
    data["current_status"] = app_status
    data["is_stale"] = is_stale_suggestion(item, app_status) if item.state == "pending" else False
    data["is_noise"] = is_noise_suggestion(item) if item.state == "pending" else False
    return data


def _matches_query(item: GmailSuggestion, needle: str) -> bool:
    if not needle:
        return True
    haystack = " ".join(
        (
            item.application_label,
            item.subject,
            item.sender,
            item.sender_email,
            html.unescape(item.snippet or ""),
        )
    ).casefold()
    return needle in haystack


def query_suggestions(
    *,
    view: str = "pending",
    limit: int = 20,
    offset: int = 0,
    q: str = "",
) -> dict:
    """Return one paginated, chronologically sorted, enriched page of suggestions + tab counts."""
    all_items = load_suggestions()
    app_statuses = _app_status_map()
    counts = _compute_counts(all_items, app_statuses)
    sync_state = load_sync_state()

    if view == "actionable":
        filtered = [s for s in all_items if s.state == "pending" and bool(s.suggested_status)]
    elif view == "other":
        filtered = [s for s in all_items if s.state == "pending" and not s.suggested_status]
    elif view == "applied":
        filtered = [s for s in all_items if s.state == "applied"]
    else:
        filtered = [s for s in all_items if s.state == "pending"]

    needle = (q or "").strip().casefold()
    if needle:
        filtered = [s for s in filtered if _matches_query(s, needle)]

    ordered = sort_newest_first(filtered)
    page = ordered[offset : offset + limit]
    enriched = [
        enrich_suggestion(s, app_statuses.get(s.application_id) if s.application_id else None)
        for s in page
    ]
    return {
        "items": enriched,
        "total": len(ordered),
        "counts": counts,
        "last_synced_at": sync_state.last_synced_at or None,
    }


def cleanup_suggestions(mode: str) -> tuple[int, dict[str, int]]:
    """Dismiss pending suggestions matching a cleanup mode ('stale', 'noise', or 'other')."""
    if mode not in VALID_CLEANUP_MODES:
        raise ValueError(f"Unsupported cleanup mode: {mode}")
    all_items = load_suggestions()
    app_statuses = _app_status_map()
    target_ids: list[str] = []
    for item in all_items:
        if item.state != "pending":
            continue
        status = app_statuses.get(item.application_id) if item.application_id else None
        if mode == "stale" and is_stale_suggestion(item, status):
            target_ids.append(item.id)
        elif mode == "noise" and is_noise_suggestion(item):
            target_ids.append(item.id)
        elif mode == "other" and not item.suggested_status:
            target_ids.append(item.id)
    dismissed = dismiss_suggestions(target_ids) if target_ids else 0
    updated_counts = _compute_counts(load_suggestions(), app_statuses)
    return dismissed, updated_counts
