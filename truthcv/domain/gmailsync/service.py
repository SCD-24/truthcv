from __future__ import annotations

import html
import logging
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from email.utils import parseaddr

from truthcv.domain.applications.store import get as get_application, load_all, update as update_application
from truthcv.integrations.connections.auth.gmail import AuthError, get_valid_access_token
from truthcv.domain.screening import jev

from .client import GmailClient, GmailSyncError, _decode_body, _header
from .matcher import _app_domains, _normalize, is_noise_sender, match_message
from .model import GmailSuggestion, GmailSyncState
from .store import (
    claim_pending,
    dismiss_suggestions,
    load_suggestions,
    load_sync_state,
    merge_new_suggestions,
    save_sync_state,
)
from .views import CLOSED_STATUSES, cleanup_suggestions, query_suggestions, sort_newest_first

logger = logging.getLogger(__name__)

SYNC_THROTTLE_S = 300

#: Each sync re-searches one day before the previous sync's start; the
#: processed_message_ids dedupe makes the overlap safe.
SYNC_LOOKBACK_S = 24 * 60 * 60

#: Bounded worker count for concurrent Gmail API fetches — both the per-
#: application list_messages queries in _collect_message_ids and the
#: per-message get_metadata prefetch in run_sync share this same pool size,
#: so a sync run never opens more than this many concurrent Gmail requests
#: regardless of how many applications or new messages there are.
GMAIL_FETCH_MAX_WORKERS = 4


#: Serializes concurrent run_sync() callers without touching store._SUGGESTIONS_LOCK.
_SYNC_LOCK = threading.Lock()


def build_gmail_client() -> GmailClient:
    try:
        return GmailClient(get_valid_access_token())
    except AuthError as exc:
        raise GmailSyncError(str(exc), reconnect_required=exc.reconnect_required) from exc


_ASSESSMENT_DOMAINS = (
    "assessio.online",
    "codility.com",
    "hackerrank.com",
    "testgorilla.com",
    "codesignal.com",
    "karat.com",
)
_ASSESSMENT_INVITE_RE = re.compile(
    r"\b(?:technical assessment|coding assessment|coding challenge|take[- ]home (?:assignment|challenge|test)|assessment for your application|online assessment)\b",
    re.IGNORECASE,
)
_ASSESSMENT_COMPLETION_RE = re.compile(
    r"\b(?:completed assessments?|consent confirmation|thank you for completing)\b",
    re.IGNORECASE,
)


def _looks_like_assessment_invite(sender: str, subject: str, body: str) -> bool:
    """Heuristic check for an assessment invite when Jev confirmed neither rejection nor interview."""
    combined = f"{subject}\n{body[:2000]}"
    if _ASSESSMENT_COMPLETION_RE.search(combined):
        return False
    if _ASSESSMENT_INVITE_RE.search(combined):
        return True
    email = _sender_email(sender)
    domain = email.partition("@")[2]
    return any(domain == d or domain.endswith(f".{d}") for d in _ASSESSMENT_DOMAINS) and "assessment" in subject.lower()


def _classify_message(subject: str, body: str, sender: str = "") -> tuple[str, str]:
    """Classify an employer reply with Jev alone — no model-routed LLM call.

    Confirms the rejection statement first, then the interview statement,
    against the same "subject\\n\\nbody" text a match is scored against,
    with the body truncated to 12000 characters so a large thread stays
    well under Jev's timeout instead of failing open to "other".
    Whichever confirms first wins; if neither confirms, an obvious assessment
    invite is tagged ("assessment", "Waiting") for operator review (never
    auto-applied), and everything else is classified "other".
    """
    state = f"{subject}\n\n{body[:12000]}"
    rejection_statement, rejection_status = _CONFIRM_STATEMENTS["rejection"]
    interview_statement, interview_status = _CONFIRM_STATEMENTS["interview"]
    confirmed = jev.confirm_many(
        {"rejection": rejection_statement, "interview": interview_statement},
        state,
    )
    if confirmed.get("rejection"):
        return "rejection", rejection_status
    if confirmed.get("interview"):
        return "interview", interview_status
    if _looks_like_assessment_invite(sender, subject, body):
        return "assessment", "Waiting"
    return "other", ""


ALLOWED_ACCEPT_STATUSES = frozenset({"Rejected", "Waiting", "Interviewing", "Offer"})


def _application_query(app, last_synced_at: float) -> str:
    """Gmail query scoped to one application's domains/company, after a cursor.

    Reuses matcher._app_domains — the same website/application_url domains
    and company token match_message later scores attribution against — so
    the query and the eventual attribution stay in sync. Also ORs in a
    quoted full-text search on the application's company name (with any
    double quotes stripped out first, so the quoted term can't be broken
    out of), so an application with a company but no usable domain (or a
    sender that doesn't match the domain heuristic) is still searched.
    Returns "" only when the application has neither domain nor company
    signal to search on, so the caller can skip it rather than issuing an
    unscoped query.

    The after: cursor is the previous sync's start minus SYNC_LOOKBACK_S
    (one day), so slightly late-indexed mail is still picked up.
    """
    domains = _app_domains(app)
    company = str(getattr(app, "company", "") or "").replace('"', "").strip()
    has_company_signal = bool(_normalize(company))
    if not domains and not has_company_signal:
        return ""
    terms = [f"from:{d}" for d in sorted(domains)]
    if has_company_signal:
        terms.append(f'"{company}"')
    scoped = " OR ".join(terms)
    parts = [f"({scoped})"]
    if last_synced_at > 0:
        parts.append(f"after:{max(0, int(last_synced_at) - SYNC_LOOKBACK_S)}")
    return " ".join(parts)


def _pending_candidates():
    """Applications not yet in a closed status (Interviewing/Offer/Rejected).

    status is an unvalidated str, so this is a closed-set exclusion rather
    than an allowlist — anything not explicitly closed (Draft, Applied,
    Waiting, blank, or unrecognized) is still worth scanning. A Draft is
    also dropped when another non-Draft, non-closed candidate shares its
    normalized company name — that company is already watched via the
    other application, and leaving both in would tie the matcher's scoring
    and cause match_message to return None,
    silently dropping the message and burning its id from processed_message_ids.
    """
    candidates = [app for app in load_all() if app.status not in CLOSED_STATUSES]
    watched_companies = {
        _normalize(str(getattr(app, "company", "") or ""))
        for app in candidates
        if app.status != "Draft"
    }
    watched_companies.discard("")
    return [
        app
        for app in candidates
        if app.status != "Draft" or _normalize(str(getattr(app, "company", "") or "")) not in watched_companies
    ]


def _sender_email(value: str) -> str:
    return parseaddr(value)[1].strip().lower()


def _sorted_pending(items: list[GmailSuggestion]) -> list[GmailSuggestion]:
    return sort_newest_first(item for item in items if item.state == "pending")


def pending_suggestions() -> list[GmailSuggestion]:
    return _sorted_pending(load_suggestions())


def list_pending(limit: int, offset: int) -> tuple[list[GmailSuggestion], int]:
    """One page of pending suggestions, newest first, plus the total pending count."""
    pending = pending_suggestions()
    return pending[offset : offset + limit], len(pending)


class SuggestionNotFound(LookupError):
    """No suggestion exists with the requested id."""


class SuggestionNotAcceptable(ValueError):
    """The suggestion is not pending or carries no status to apply."""


def accept(suggestion_id: str, status_override: str | None = None) -> GmailSuggestion:
    """Apply a pending suggestion's status (or explicit override) to its application.

    Raises SuggestionNotFound for an unknown id and SuggestionNotAcceptable when the
    suggestion is not pending, carries no status to apply (without a valid override),
    or its application no longer exists; the application is untouched then.
    """
    item = next((s for s in load_suggestions() if s.id == suggestion_id), None)
    if item is None:
        raise SuggestionNotFound(suggestion_id)
    if status_override is not None and status_override not in ALLOWED_ACCEPT_STATUSES:
        raise SuggestionNotAcceptable(suggestion_id)
    target_status = status_override if status_override is not None else item.suggested_status
    if item.state != "pending" or not target_status:
        raise SuggestionNotAcceptable(suggestion_id)
    if get_application(item.application_id) is None:
        raise SuggestionNotAcceptable(suggestion_id)
    # Claim first, atomically: a concurrent dismiss/accept that already moved
    # the suggestion out of pending wins, and the application stays untouched.
    claimed = claim_pending(
        suggestion_id,
        "applied",
        "confirmed",
        suggested_status=target_status,
    )
    if claimed is None:
        raise SuggestionNotAcceptable(suggestion_id)
    _apply_decision(
        item.application_id, target_status, item.id, item.sender, item.subject, item.date, accepted=True
    )
    return claimed


def list_filtered(*, view: str = "pending", limit: int = 20, offset: int = 0, q: str = "") -> dict:
    """Filtered, enriched, chronologically sorted page of suggestions plus tab counts."""
    return query_suggestions(view=view, limit=limit, offset=offset, q=q)


def cleanup(mode: str) -> tuple[int, dict[str, int]]:
    """Bulk-dismiss pending suggestions matching a cleanup mode ('stale', 'noise', 'other')."""
    return cleanup_suggestions(mode)


def dismiss(ids) -> int:
    """Dismiss the given pending suggestions; return how many changed."""
    return dismiss_suggestions(ids)


def _collect_message_ids(client: GmailClient, pending_apps: list, sync_state: GmailSyncState, processed_ids: set[str]) -> list[str]:
    """Distinct new message ids across every non-closed application's scoped query.

    Issues one Gmail query per non-closed application (skipping any with no
    domain or company signal), and dedupes ids already in ``processed_ids``
    or seen earlier in this same run — a message can legitimately match
    more than one application's query.

    The queries are built up front, in application order, then run
    concurrently on a bounded thread pool (GMAIL_FETCH_MAX_WORKERS workers)
    since each is an independent Gmail API round trip. Futures are resolved
    inside the with-block, in application order, so a raised exception is
    the same one a serial run would have raised first — not whichever query
    happened to fail first in wall-clock time. On the first exception,
    executor.shutdown(cancel_futures=True) cancels every query still queued
    behind the workers (an in-flight query still finishes) before the
    exception is re-raised unchanged. Results are then merged into
    seen_ids/seen_set SERIALLY, one query's results at a time in that same
    order, so the dedupe order — and which id "wins" when a message matches
    more than one query — stays identical to a plain serial run.
    """
    queries: list[str] = []
    seen_queries: set[str] = set()
    for app in pending_apps:
        query = _application_query(app, sync_state.last_synced_at)
        if query and query not in seen_queries:
            seen_queries.add(query)
            queries.append(query)
    if not queries:
        return []
    logger.info("gmail sync: dispatching %d list_messages queries (max_workers=%d)", len(queries), GMAIL_FETCH_MAX_WORKERS)
    with ThreadPoolExecutor(max_workers=GMAIL_FETCH_MAX_WORKERS) as executor:
        futures = [executor.submit(client.list_messages, query) for query in queries]
        try:
            results = [future.result() for future in futures]
        except BaseException:
            # Cancel every still-queued query and re-raise unchanged.
            executor.shutdown(cancel_futures=True)
            raise
    seen_ids: list[str] = []
    seen_set: set[str] = set()
    for result in results:
        for item in result:
            message_id = str(item.get("id", ""))
            if not message_id or message_id in processed_ids or message_id in seen_set:
                continue
            seen_set.add(message_id)
            seen_ids.append(message_id)
    return seen_ids


# Classification -> (Jev confirmation statement, status to apply on confirm).
# Only these two classifications ever auto-apply a status; everything else
# (other) is left for the operator to review manually.
_CONFIRM_STATEMENTS = {
    "rejection": ("This email tells the candidate their job application was rejected.", "Rejected"),
    "interview": ("This email invites the candidate to interview for the job application.", "Interviewing"),
}


def _evidence_note(message_id: str, sender: str, subject: str, date: str, accepted: bool = False) -> str:
    """One evidence paragraph documenting an auto-applied (or user-accepted) status change."""
    prefix = (
        "Gmail sync: status updated from an employer reply you accepted "
        if accepted
        else "Gmail sync: status auto-updated from an employer reply "
    )
    return (
        f"{prefix}"
        f'(message {message_id}, from {sender}, subject "{subject}", {date}).'
    )


def _apply_decision(
    app_id: str, status: str, message_id: str, sender: str, subject: str, date: str, accepted: bool = False
) -> None:
    """Set an application's status from an employer reply, with evidence (accepted marks a user accept)."""
    app = get_application(app_id)
    existing_notes = (app.notes if app else "").strip()
    note = _evidence_note(message_id, sender, subject, date, accepted)
    notes = f"{existing_notes}\n\n{note}" if existing_notes else note
    update_application(app_id, {"status": status, "response_received": True, "notes": notes})


def _process_message(client: GmailClient, message_id: str, metadata: dict, pending_apps: list, by_id: dict[str, GmailSuggestion]) -> None:
    """Match and classify one already-fetched message; record a suggestion if matched.

    ``metadata`` is the message's get_metadata payload, fetched ahead of
    time by run_sync's prefetch (see run_sync) rather than fetched here —
    this function itself does no concurrent work, so classification,
    get_full, the by_id mutation, and _apply_decision all still run
    serially on the caller's thread, in application order.

    A rejection/interview classification is a Jev confirmation in itself
    (see _classify_message), so it auto-applies immediately — the matched
    application's status is updated with evidence in its notes and the
    suggestion is recorded as applied — but only when the match itself is
    not low-confidence: medium/high matches auto-apply, while a low match is
    too weak a link to act on unattended, so it stays pending for the user to
    accept (see accept) or dismiss, with the classification recorded. Any other
    classification is left pending and no application is touched.
    """
    sender = _header(metadata, "From")
    to = _header(metadata, "To")
    subject = _header(metadata, "Subject")
    date = _header(metadata, "Date")
    if is_noise_sender(sender, subject):
        return
    snippet = html.unescape(str(metadata.get("snippet", "")))
    match = match_message(pending_apps, sender=sender, subject=subject, snippet=snippet, to=to)
    if match is None:
        return
    full = client.get_full(message_id)
    body = _decode_body(full.get("payload") or {})
    classification, suggested_status = _classify_message(subject, body, sender=sender)
    if message_id in by_id:
        return
    decision = ""
    suggestion_state = "pending"
    if suggested_status and classification in _CONFIRM_STATEMENTS and match.confidence != "low":
        _apply_decision(match.application_id, suggested_status, message_id, sender, subject, date)
        suggestion_state = "applied"
        decision = "confirmed"
    by_id[message_id] = GmailSuggestion(
        id=message_id,
        application_id=match.application_id,
        application_label=match.application_label,
        sender=sender,
        sender_email=_sender_email(sender),
        subject=subject,
        date=date,
        snippet=snippet,
        classification=classification,
        suggested_status=suggested_status,
        match_confidence=match.confidence,
        match_evidence=match.evidence,
        state=suggestion_state,
        decision=decision,
    )


def run_sync(*, force: bool = False) -> dict:
    with _SYNC_LOCK:
        sync_state = load_sync_state()
        now = time.time()
        if not force and sync_state.last_synced_at and now - sync_state.last_synced_at < SYNC_THROTTLE_S:
            return {
                "skipped": True,
                "last_synced_at": sync_state.last_synced_at,
                "processed": 0,
                "suggestions": len(_sorted_pending(load_suggestions())),
            }
        client = build_gmail_client()
        try:
            existing = load_suggestions()
            by_id = {item.id: item for item in existing}
            existing_ids = set(by_id)
            processed_ids = set(sync_state.processed_message_ids)
            pending_apps = _pending_candidates()
            new_processed = _collect_message_ids(client, pending_apps, sync_state, processed_ids)
            if new_processed:
                # Prefetch get_metadata for every new message id concurrently,
                # bounded by GMAIL_FETCH_MAX_WORKERS. Each future is resolved inside
                # the with-block in application order and its message is processed
                # IMMEDIATELY — so, exactly like a serial run, every message before a
                # failing fetch has already been classified and applied when the
                # exception surfaces. On the first exception,
                # executor.shutdown(cancel_futures=True) cancels every fetch still
                # queued behind the workers (an in-flight fetch still finishes)
                # before it is re-raised unchanged.
                logger.info("gmail sync: prefetching metadata for %d messages (max_workers=%d)", len(new_processed), GMAIL_FETCH_MAX_WORKERS)
                with ThreadPoolExecutor(max_workers=GMAIL_FETCH_MAX_WORKERS) as executor:
                    metadata_futures = [(message_id, executor.submit(client.get_metadata, message_id)) for message_id in new_processed]
                    try:
                        for message_id, future in metadata_futures:
                            _process_message(client, message_id, future.result(), pending_apps, by_id)
                    except BaseException:
                        executor.shutdown(cancel_futures=True)
                        raise
            sync_state.last_synced_at = now
            sync_state.processed_message_ids = sorted(processed_ids.union(new_processed))
            merged = merge_new_suggestions([s for i, s in by_id.items() if i not in existing_ids], now=now)
            save_sync_state(sync_state)
            return {
                "skipped": False,
                "last_synced_at": sync_state.last_synced_at,
                "processed": len(new_processed),
                "suggestions": len(_sorted_pending(merged)),
            }
        finally:
            close = getattr(client, "close", None)
            if callable(close):
                close()
