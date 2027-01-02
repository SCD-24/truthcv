"""Persistence for job screening records against the ./data volume.

Mirrors truthcv/domain/applications/store.py and truthcv/domain/truth/store.py: one JSON file on the shared
data volume.

Every function that mutates the list runs its whole load-modify-write inside
``datafile.locked``. The agent writes screenings over MCP into the same `app`
process the operator's browser talks to, so two writers racing here is routine
rather than exotic, and without the lock one of the two records is silently
dropped. See ``datafile`` for what each half of that guarantee buys.
"""

from __future__ import annotations

import json
import threading
from datetime import datetime, timedelta, timezone
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import NamedTuple

from truthcv.domain.agentconfig.store import is_blocked as _is_blocked
from truthcv.domain.agentconfig.store import load as _agent_config_load
from truthcv.domain.companyresearch.store import open_contradictions as _open_contradictions
from truthcv.infra.storage import atomic_write_text, locked
from truthcv.infra.storage import data_dir

from .criteria import (
    validate_eor_stated,
    validate_language_requirement,
    validate_remote_arrangement,
    validate_stated_text,
)
from .model import APPROVAL_VALUES, Screening, new_id, validate_blocker
from .rejection_categories import REJECTION_CATEGORIES, normalize_failing_criterion
from truthcv.infra.identity.url import posting_dedupe_key

# screening_blocker values that stay operator-actionable: the operator can sign
# in themselves (login_required). 'not_found', 'expired' and 'unreadable' are
# deliberately excluded — unreadable records do not queue: they are
# placeholders that a later real screening of the same posting supersedes, and
# there is no decision to put to the operator.
QUEUEING_BLOCKERS = ("login_required",)

# screening_blocker values describing a posting that was never evaluated and
# never put to the operator either: the agent saw a dead link, an expired
# listing or an unreadable page, and (being outside QUEUEING_BLOCKERS) the
# record did not queue. Unreadable records are placeholders that a later real
# screening of the same posting supersedes. A
# record like that holds no judgement, so it must not permanently suppress a
# re-screen the way a real verdict does — a board that 404s for an afternoon
# would otherwise blacklist a live posting that nobody ever sees again. See
# `_is_unread_placeholder`.
UNREAD_BLOCKERS = ("not_found", "expired", "unreadable")
# Consecutive unread-blocker attempts before a posting stops being re-queued
# on every run. Lets a transient 404 or slow page retry a couple of runs while
# preventing permanently unreadable aggregator pages from looping forever.
MAX_UNREAD_RETRIES = 3

# Bounds for `rejected_page`: the page size is clamped into this range.
REJECTED_PAGE_MIN_LIMIT = 1
REJECTED_PAGE_MAX_LIMIT = 200
REJECTED_ALL = "all"
NO_REJECTION_CATEGORY = "none"


class RejectedRow(NamedTuple):
    """A rejected screening and who rejected it: 'agent' or 'operator'."""

    screening: Screening
    rejected_by: str


def screenings_path() -> Path:
    return data_dir() / "screenings.json"


def _now() -> str:
    """UTC ISO-8601 timestamp; single source so created/updated stay consistent."""
    return datetime.now(timezone.utc).isoformat()


_CACHE_LOCK = threading.Lock()
_LOAD_CACHE: tuple[tuple[str, int, int, int], list[dict]] | None = None


def load_all() -> list[Screening]:
    """Every screening record; empty list if the file is missing or invalid.

    Fails safe on a malformed file (returns []) so a hand-edited or partially
    written JSON never crashes the app on startup. Caches parsed dicts keyed on
    ``(path, mtime_ns, size, ino)`` and always returns fresh ``Screening``
    instances so callers mutating a record cannot corrupt the cache.
    """
    global _LOAD_CACHE
    p = screenings_path()
    try:
        st = p.stat()
    except OSError:
        return []
    key = (str(p), st.st_mtime_ns, st.st_size, st.st_ino)
    with _CACHE_LOCK:
        cached = _LOAD_CACHE
        if cached is not None and cached[0] == key:
            rows = cached[1]
        else:
            rows = None
    if rows is None:
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return []
        if not isinstance(raw, list):
            return []
        rows = [item for item in raw if isinstance(item, dict)]
        with _CACHE_LOCK:
            _LOAD_CACHE = (key, rows)
    return [Screening.from_dict(item) for item in rows]


def _rejection_category(screening: Screening) -> str:
    """Category key for a rejection: 'none' if blank, itself if known, else 'other'."""
    value = screening.failing_criterion
    if not value:
        return NO_REJECTION_CATEGORY
    return value if value in REJECTION_CATEGORIES else "other"


def _rejected_rows(screenings: list[Screening]) -> list[RejectedRow]:
    """Agent and operator rejections, de-duplicated by id, newest first.

    Agent rejections (rejected verdict, no operator decision, not blocked at
    screening time) come first so the agent wins a tie on id. Rows the operator
    cleared from the list are left out; they stay stored and blocking.
    """
    agent = [
        RejectedRow(s, "agent")
        for s in screenings
        if s.verdict == "rejected" and not s.approval and not s.screening_blocker
    ]
    operator = [RejectedRow(s, "operator") for s in screenings if s.approval == "rejected"]
    rows: dict[str, RejectedRow] = {}
    for row in agent + operator:
        rows.setdefault(row.screening.id, row)
    visible = [r for r in rows.values() if not r.screening.rejection_cleared]
    return sorted(visible, key=lambda r: r.screening.created_at, reverse=True)


def _category_counts(rows: list[RejectedRow]) -> list[tuple[str, int]]:
    """Present categories with their counts, in canonical order then 'none'."""
    counts: dict[str, int] = {}
    for row in rows:
        key = _rejection_category(row.screening)
        counts[key] = counts.get(key, 0) + 1
    order = (*REJECTION_CATEGORIES, NO_REJECTION_CATEGORY)
    return [(k, counts[k]) for k in order if k in counts]


def rejected_page(
    limit: int, offset: int, category: str = REJECTED_ALL
) -> tuple[list[RejectedRow], int, list[tuple[str, int]]]:
    """One page of rejected screenings, the matching total and category counts.

    Returns ``(page, total, counts)`` from ONE ``load_all`` read, so all three
    describe the same file (see ``truthcv.domain.runs.store.list_page``). ``total`` and the
    page are after the ``category`` filter; ``counts`` cover the whole
    rejected population before it. An unknown category matches nothing.
    """
    rows = _rejected_rows(load_all())
    counts = _category_counts(rows)
    if category != REJECTED_ALL:
        rows = [r for r in rows if _rejection_category(r.screening) == category]
    start = max(offset, 0)
    size = min(max(limit, REJECTED_PAGE_MIN_LIMIT), REJECTED_PAGE_MAX_LIMIT)
    return rows[start : start + size], len(rows), counts


def clear_rejected(category: str = REJECTED_ALL) -> int:
    """Hide listed rejections from the Rejected list; return how many were hidden.

    Flags rows rather than deleting them, so each posting stays blocked and
    keeps its ``cooldown_expires``. ``category`` limits it to one rejection
    category. The read and write share one lock.
    """
    with locked(screenings_path()):
        screenings = load_all()
        rows = _rejected_rows(screenings)
        if category != REJECTED_ALL:
            rows = [r for r in rows if _rejection_category(r.screening) == category]
        for row in rows:
            row.screening.rejection_cleared = True
        if rows:
            _write_all(screenings)
    return len(rows)


def _write_all(screenings: list[Screening]) -> None:
    """Persist the full list to screenings.json.

    Callers must already hold ``locked(screenings_path())`` — this writes the
    list it is given and does no reconciliation, so an unguarded caller
    overwrites whatever another writer stored since it loaded.
    """
    global _LOAD_CACHE
    p = screenings_path()
    rows = [s.to_dict() for s in screenings]
    atomic_write_text(
        p,
        json.dumps(rows, ensure_ascii=False, separators=(",", ":")),
    )
    try:
        st = p.stat()
        key = (str(p), st.st_mtime_ns, st.st_size, st.st_ino)
        with _CACHE_LOCK:
            _LOAD_CACHE = (key, rows)
    except OSError:
        with _CACHE_LOCK:
            _LOAD_CACHE = None


def get(screening_id: str) -> Screening | None:
    """The screening with this id, or None."""
    return next((s for s in load_all() if s.id == screening_id), None)


def find_by_url(url: str, profile: str | None = None) -> Screening | None:
    """The existing screening for the posting ``url`` names, or None.

    With ``profile``, only a non-placeholder record that would block a new
    screening for that profile counts: a URL-wide record (no profile) or one
    under the same profile. ``None`` keeps the first-match behaviour.

    Matches on ``posting_dedupe_key`` rather than the raw string, so the same
    job arriving from a board listing, a job alert and a direct link is one
    posting. A blank or unparseable ``url`` has an empty key and matches
    nothing — two records the store could not resolve to a posting are not
    thereby the same posting.
    """
    key = posting_dedupe_key(url)
    if not key:
        return None
    if profile is None:
        return _find_by_key(load_all(), key)
    want = _profile_key(profile)
    return next(
        (
            s
            for s in _real_records(load_all(), key)
            if _profile_key(s.profile) in ("", want)
        ),
        None,
    )


def _find_by_key(screenings: list[Screening], key: str) -> Screening | None:
    """First record in ``screenings`` whose url has dedupe key ``key``.

    Split out so ``create_or_get`` can run the lookup against the list it
    already loaded inside the lock, instead of re-reading the file.
    """
    return next((s for s in screenings if posting_dedupe_key(s.url) == key), None)


def _is_unread_placeholder(screening: Screening) -> bool:
    """Whether ``screening`` may be superseded by a fresh screening of the same
    posting.

    True only for a record that holds nothing anyone could lose: the agent
    could not read the posting at all (an UNREAD_BLOCKERS blocker), the
    operator was never asked and never decided (`approval` empty), and no
    application attempt or run claim was ever made against it. Those last two
    are already implied by the empty approval — only an approved item is
    handed out or attempted — and are checked anyway, because this function's
    caller overwrites the record and the cost of being wrong is a lost
    application attempt.
    """
    return (
        screening.screening_blocker in UNREAD_BLOCKERS
        and not screening.approval
        and not screening.apply_attempts
        and not screening.claimed_by_run
    )


_ACTIVE_APPROVALS = ("pending", "approved", "applied")
# Approval states still waiting in the operator queue (not yet applied/rejected).
_QUEUED_APPROVALS = ("pending", "approved")


def _profile_key(s: str) -> str:
    """Comparison form of a profile name: trimmed and case-folded."""
    return s.strip().casefold()


def _is_queueing(screening: Screening) -> bool:
    """Whether ``screening`` is (or would be) an approval-queue item."""
    return (
        screening.verdict in ("passed", "deferred")
        or screening.screening_blocker in QUEUEING_BLOCKERS
    )


def _real_records(screenings: list[Screening], key: str) -> list[Screening]:
    """Non-placeholder records whose url has dedupe key ``key``."""
    return [
        s
        for s in screenings
        if posting_dedupe_key(s.url) == key and not _is_unread_placeholder(s)
    ]


def _blocking_record(
    screenings: list[Screening], key: str, new: Screening
) -> Screening | None:
    """The existing record that stops ``new`` being stored, or None.

    Only non-placeholder records block. A URL-wide record (no profile) blocks
    everything; a record under the same profile blocks; a queueing ``new``
    is blocked by any queueing record; a profile-less ``new`` is blocked by
    a record under any other profile.
    """
    real = _real_records(screenings, key)
    profile = _profile_key(new.profile)
    if new.approval:
        active = next((s for s in real if s.approval in _ACTIVE_APPROVALS), None)
        if active is not None:
            return active
    for s in real:
        if not _profile_key(s.profile) or _profile_key(s.profile) == profile:
            return s
    if _is_queueing(new):
        queued = next((s for s in real if _is_queueing(s)), None)
        if queued is not None:
            return queued
    return real[0] if real and not profile else None


def screened_groups() -> tuple[dict[str, list[Screening]], set[str]]:
    """Group non-placeholder screenings by dedupe key and find unread-exhausted keys.

    A posting whose unread-blocker attempts have reached ``MAX_UNREAD_RETRIES``
    (across in-place supersedes via ``unread_attempts`` or historical duplicate
    rows that now collapse to the same key) is returned in ``exhausted`` so it
    stops looping on every run.
    """
    real_by_key: dict[str, list[Screening]] = {}
    unread_counts: dict[str, int] = {}
    for s in load_all():
        key = posting_dedupe_key(s.url)
        if not key:
            continue
        if _is_unread_placeholder(s):
            unread_counts[key] = unread_counts.get(key, 0) + max(1, s.unread_attempts)
        else:
            real_by_key.setdefault(key, []).append(s)
    exhausted = {k for k, count in unread_counts.items() if count >= MAX_UNREAD_RETRIES}
    return real_by_key, exhausted


def screened_dedupe_keys(enabled_profiles: Iterable[str] | None = None) -> set[str]:
    """Dedupe keys of every posting already screened, for filtering a feed.

    A key counts as screened when it has a URL-wide record, any queueing
    record, or — when ``enabled_profiles`` is non-empty — records covering
    every enabled profile. Without profiles, any real record counts.

    Excludes fresh unread placeholders (`_is_unread_placeholder`): those hold no
    judgement and `create_or_get` overwrites them in place, so a posting
    behind one has not actually been screened and the agent should still see
    it in the feed rather than have it silently dropped as "already done". Once
    a posting hits ``MAX_UNREAD_RETRIES`` consecutive unread-blocker attempts,
    it is included here so permanently unreadable pages stop being hammered.
    A screening whose url has no resolvable dedupe key contributes nothing.
    """
    wanted = {_profile_key(p) for p in enabled_profiles or [] if p and p.strip()}
    by_key, exhausted = screened_groups()
    return exhausted | {k for k, recs in by_key.items() if _covers(recs, wanted)}


def _covers(records: list[Screening], wanted: set[str]) -> bool:
    """Whether real ``records`` for one posting count it as screened."""
    if not wanted:
        return True
    if any(
        not _profile_key(s.profile) or _is_queueing(s) or s.approval in _ACTIVE_APPROVALS
        for s in records
    ):
        return True
    return wanted <= {_profile_key(s.profile) for s in records}


def create_or_get(fields: dict) -> tuple[Screening, bool]:
    """Create a screening, or return the one this posting already has.

    Returns ``(record, created)``. ``created`` is False when a blocking record
    exists (URL-wide, same profile, queueing vs queueing, or a profile-less
    new record vs any record); the blocking
    record is returned untouched, nothing is written, and the screening passed
    in is discarded. A record under a different profile with no blocking rule
    gives ``created=True``.

    The placeholder case is an unread placeholder — a dead-link or expired-listing
    blocker nobody was ever asked about (``_is_unread_placeholder``) — which is
    overwritten in place by the new screening, keeping the original record's id
    and created_at. It is ``created=True``: the call recorded a new screening. This is
    what stops a board that 404s for an afternoon from permanently suppressing
    a live posting, which would be invisible because such records never queue.

    One record per posting per profile, whatever either record's verdict or
    approval says. An operator who rejected a posting had it re-screened and
    re-queued on every run, because the rejection is recorded as ``approval``
    on one record and nothing compared URLs. A record with no profile is still
    URL-wide (it blocks every profile, and a profile-less new record is blocked
    by any existing one), so an operator rejection on it keeps the posting
    out. Yet a posting rejected for profile A may still be recorded for
    profile B. At most one *queueing* record (passed/deferred or a queueing
    blocker) exists per posting, so the approval queue and applications stay
    one item per posting. Enforced here, at the single write
    path all three callers share (the agent's ``record_screening``, ``POST
    /api/screenings``, and the historical importer), so no caller can route
    around it.

    The lookup and the append happen under one lock, which is what makes this
    a claim rather than a request: two runs recording the same posting at the
    same moment cannot both create a record.

    Deleting a screening is the deliberate escape hatch — it drops the record
    and with it the block, so a posting genuinely re-listed under the same URL
    can be screened again.
    """
    now = _now()
    screening = Screening(id=new_id(), created_at=now, updated_at=now)
    _apply_editable(screening, fields)
    _normalize_if_rejected(screening)
    if screening.screening_blocker:
        # Strict here even though the store is otherwise lenient for the legacy
        # importer: this field is new and has no legacy data to tolerate, and an
        # unrecognised blocker would silently strand the record.
        screening.screening_blocker = validate_blocker(screening.screening_blocker)
    if screening.profile:
        # Free text naming a JobProfile; no fixed vocabulary to validate against.
        screening.profile = screening.profile.strip()
    if screening.remote_arrangement:
        # Same rationale as screening_blocker above: new field, no legacy data.
        screening.remote_arrangement = validate_remote_arrangement(
            screening.remote_arrangement
        )
    if screening.language_requirement:
        screening.language_requirement = validate_language_requirement(
            screening.language_requirement
        )
    if screening.eor_stated:
        # Same rationale as screening_blocker above: new field, no legacy data.
        screening.eor_stated = validate_eor_stated(screening.eor_stated)
    if screening.salary_stated:
        screening.salary_stated = validate_stated_text(screening.salary_stated)
    if screening.employment_country_stated:
        screening.employment_country_stated = validate_stated_text(
            screening.employment_country_stated
        )
    if screening.role_type_stated:
        screening.role_type_stated = validate_stated_text(screening.role_type_stated)
    if screening.location_stated:
        screening.location_stated = validate_stated_text(screening.location_stated)
    # A deferred screening is an unresolved decision, so it enters the operator's
    # approval queue. In semi-auto a *passing* one does too: the operator, not
    # the agent, decides whether to apply. A screening_blocker means the agent
    # could not even read the posting to reach a verdict — that queues only when
    # the blocker is one the operator can actually act on (QUEUEING_BLOCKERS,
    # i.e. login_required): 'not_found' and 'expired' describe a posting that no
    # longer exists, and 'unreadable' records do not queue either — they are
    # placeholders a later real screening supersedes. Set here rather than accepted from
    # `fields`: the agent's record_screening reaches this function directly,
    # and approval is not its to grant.
    if screening.verdict == "deferred" or screening.screening_blocker in QUEUEING_BLOCKERS:
        screening.approval = "pending"
    elif screening.verdict == "passed" and _agent_config_load().mode == "semi":
        screening.approval = "pending"
    key = posting_dedupe_key(screening.url)
    with locked(screenings_path()):
        screenings = load_all()
        if key:
            blocker = _blocking_record(screenings, key, screening)
            if blocker is not None:
                return blocker, False
            existing = next(
                (
                    s
                    for s in screenings
                    if posting_dedupe_key(s.url) == key
                    and _is_unread_placeholder(s)
                ),
                None,
            )
            if existing is not None:
                # Supersede (created=True: this call did record a new
                # screening, so callers must treat it as one): the new screening takes the old record's identity
                # so nothing referring to it by id is orphaned, and keeps the
                # run that first recorded the posting when this call names
                # none. Unreadable records are placeholders; every other field on
                # `existing` is a default, except that an unreadable record may
                # carry posting_text, which this supersede drops.
                screening.id = existing.id
                screening.created_at = existing.created_at
                screening.run_id = screening.run_id or existing.run_id
                if _is_unread_placeholder(screening):
                    screening.unread_attempts = max(1, existing.unread_attempts) + 1
                screenings[screenings.index(existing)] = screening
                _write_all(screenings)
                return screening, True
        if _is_unread_placeholder(screening):
            screening.unread_attempts = 1
        screenings.append(screening)
        _write_all(screenings)
    return screening, True


def _normalize_if_rejected(screening: Screening) -> None:
    """Canonicalize failing_criterion, but only for rejected records."""
    if (screening.verdict or "").strip().casefold() == "rejected":
        screening.failing_criterion = normalize_failing_criterion(
            screening.failing_criterion
        )


def create(fields: dict) -> Screening:
    """Create a new screening record from client-supplied editable fields.

    Delegates to ``create_or_get`` and discards the created flag: a caller
    that needs to tell a fresh record from an existing one for this posting
    must call that instead.
    """
    return create_or_get(fields)[0]


def update(screening_id: str, patch: dict) -> Screening | None:
    """Patch a screening's editable fields; returns the updated record."""
    with locked(screenings_path()):
        screenings = load_all()
        screening = next((s for s in screenings if s.id == screening_id), None)
        if screening is None:
            return None
        _apply_editable(screening, patch)
        _normalize_if_rejected(screening)
        screening.updated_at = _now()
        _write_all(screenings)
    return screening


def delete(screening_id: str) -> bool:
    """Remove a screening record.

    Does not touch the cover-letter draft; callers that need it gone too
    go through ``truthcv.services.screenings.delete_screening``.

    Returns:
        True if the screening existed and was removed.
    """
    with locked(screenings_path()):
        screenings = load_all()
        screening = next((s for s in screenings if s.id == screening_id), None)
        if screening is None:
            return False
        _write_all([s for s in screenings if s.id != screening_id])
    return True


def delete_many(ids: list[str]) -> list[tuple[str, bool]]:
    """Remove several screening records in one write.

    Loads the list once and writes the survivors once; cover-letter drafts
    are not touched (see ``truthcv.services.screenings.delete_screenings``). Unknown ids are reported False rather than
    raising, so a partially-stale selection from the client is not fatal.

    Args:
        ids: Screening ids to remove, in the order to report results.

    Returns:
        One (id, ok) pair per input id, in input order.
    """
    with locked(screenings_path()):
        screenings = load_all()
        existing_ids = {s.id for s in screenings}
        to_delete = {i for i in ids if i in existing_ids}
        if to_delete:
            _write_all([s for s in screenings if s.id not in to_delete])
    return [(i, i in to_delete) for i in ids]


class ApprovalConflict(ValueError):
    """Another record for the same posting already holds the approval."""


def _approval_guard(approval: str):
    """Build a `_mutate` guard refusing a second approved/pending record."""

    def guard(screening: Screening, screenings: list[Screening]) -> None:
        key = posting_dedupe_key(screening.url)
        if approval not in ("approved", "pending") or not key:
            return
        for other in screenings:
            if (
                other.id != screening.id
                and posting_dedupe_key(other.url) == key
                and other.approval in _ACTIVE_APPROVALS
            ):
                raise ApprovalConflict(
                    f"Screening {other.id} already holds the approval for this posting."
                )

    return guard


def _approval_applier(approval: str):
    """Build the `_mutate` apply step for a new approval state.

    An operator rejection stamps a same-role cooldown, so the same job does not
    re-enter the approval queue under a different link; moving back to pending
    (un-reject) clears it. Any non-rejected state also resets
    ``rejection_cleared``.
    """
    # Deferred: cooldown imports this module at load time.
    from .cooldown import same_role_cooldown_expiry

    def apply(screening: Screening) -> None:
        screening.approval = approval
        if approval == "rejected":
            screening.cooldown_expires = same_role_cooldown_expiry()
        elif approval in ("pending", "approved"):
            screening.cooldown_expires = ""
        if approval != "rejected":
            screening.rejection_cleared = False

    return apply


def set_approval(screening_id: str, approval: str) -> Screening | None:
    """Set a screening's approval state — the operator's decision, never the agent's.

    Raises ValueError on an unknown state rather than writing it, and
    ``ApprovalConflict`` when approving/pending would give one posting two
    holders. The check and write share one lock.
    """
    if approval not in APPROVAL_VALUES:
        raise ValueError(f"Unknown approval state '{approval}'.")
    return _mutate(
        screening_id,
        _approval_applier(approval),
        guard=_approval_guard(approval),
    )


def _approve_in_memory(
    screening: Screening, screenings: list[Screening], approval: str
) -> Screening | ApprovalConflict:
    """Guard then apply one approval to an already-loaded record; no I/O."""
    try:
        _approval_guard(approval)(screening, screenings)
    except ApprovalConflict as conflict:
        return conflict
    _approval_applier(approval)(screening)
    screening.updated_at = _now()
    return screening


def set_approval_many(
    changes: list[tuple[str, str]],
) -> list[tuple[str, Screening | ApprovalConflict | None]]:
    """Apply several approval decisions with one lock, one load, one write.

    Each pair behaves as ``set_approval`` called in order: the one-active-
    approval guard sees earlier changes in the same batch. Instead of raising,
    a refused pair is reported in place.

    Args:
        changes: ``(screening_id, approval)`` pairs, applied in order.

    Returns:
        One ``(id, outcome)`` pair per input, in input order. ``outcome`` is
        the updated ``Screening``, an ``ApprovalConflict`` instance (record
        left unchanged), or ``None`` for an unknown id. Nothing is written
        when no record changed.

    Raises:
        ValueError: any approval value is unknown; checked before the lock is
            taken, so nothing is written.
    """
    for _, approval in changes:
        if approval not in APPROVAL_VALUES:
            raise ValueError(f"Unknown approval state '{approval}'.")
    results: list[tuple[str, Screening | ApprovalConflict | None]] = []
    with locked(screenings_path()):
        screenings = load_all()
        by_id = {s.id: s for s in screenings}
        for screening_id, approval in changes:
            screening = by_id.get(screening_id)
            outcome = (
                None
                if screening is None
                else _approve_in_memory(screening, screenings, approval)
            )
            results.append((screening_id, outcome))
        if any(isinstance(o, Screening) for _, o in results):
            _write_all(screenings)
    return results


def reject_queued_where(
    matches: Callable[[Screening], bool],
    patch_for: Callable[[Screening], dict],
) -> list[Screening]:
    """Reject every queued screening ``matches`` selects: one lock, one load, one write.

    Per selected record this is ``update(id, patch_for(record))`` followed by
    ``set_approval(id, "rejected")`` (same editable-field whitelist, failing-
    criterion normalization, cooldown stamp and ``rejection_cleared`` reset),
    minus the per-record rewrite. Only records whose approval is ``pending`` or
    ``approved`` are considered; applied and other records are never touched.

    Args:
        matches: selector run on each queued record, inside the lock.
        patch_for: builds the editable-field patch for one selected record.

    Returns:
        The rejected records, in file order. Nothing is written when none match.
    """
    with locked(screenings_path()):
        screenings = load_all()
        rejected = [
            s for s in screenings if s.approval in _QUEUED_APPROVALS and matches(s)
        ]
        for screening in rejected:
            _apply_editable(screening, patch_for(screening))
            _normalize_if_rejected(screening)
            _approve_in_memory(screening, screenings, "rejected")
        if rejected:
            _write_all(screenings)
    return rejected


def record_apply_failure(
    screening_id: str,
    error: str,
    blocker: str = "",
    signin_url: str = "",
) -> Screening | None:
    """Count one failed application attempt and keep its error for the operator.

    Leaves `approval` untouched: a failure is not a decision, and the item stays
    queued for the next run.

    `blocker` is the structured reason when there is one the app can act on
    ("login_required", "captcha_required", or "needs_input"), and `signin_url`
    is the login or application page URL for operator follow-up. Both default
    to empty so the original two-argument call is unchanged.
    """

    def _bump(s: Screening) -> None:
        s.apply_attempts += 1
        s.apply_error = error
        s.apply_blocker = blocker
        s.signin_url = signin_url

    return _mutate(screening_id, _bump)


def clear_apply_failure(screening_id: str) -> Screening | None:
    """Clear a stale apply failure's operator-facing text.

    Empties `apply_error`, `apply_blocker`, and `signin_url` only. This is an
    operator action taken when the recorded failure no longer applies — e.g.
    the environment fault that caused it (not a fact about the posting or the
    operator's application) has since been fixed — not a verdict about the
    screening itself, so `approval`, `apply_attempts`, and claim fields are
    left untouched: the attempt count is kept deliberately, as history of how
    many times this item has actually been tried.
    """

    def _clear(s: Screening) -> None:
        s.apply_error = ""
        s.apply_blocker = ""
        s.signin_url = ""

    return _mutate(screening_id, _clear)


def clear_apply_failures_where(predicate: Callable[[Screening], bool]) -> int:
    """Clear apply failure fields for every matching screening in one locked write."""
    with locked(screenings_path()):
        screenings = load_all()
        now = _now()
        count = 0
        for s in screenings:
            if predicate(s):
                s.apply_error = ""
                s.apply_blocker = ""
                s.signin_url = ""
                s.updated_at = now
                count += 1
        if count:
            _write_all(screenings)
        return count


COMPANY_BLOCKED = "company_blocked"


def _apply_refusal(
    screening: Screening,
    screenings: list[Screening] | None = None,
    *,
    check_blocklist: bool = True,
) -> str:
    """"" when `screening` may be applied to; a machine-readable reason otherwise.

    "already_applied" outranks everything else: an applied item is retired
    and there is nothing left to arbitrate. "contradictory_research" fires
    when the company has an unresolved contradiction in companyresearch — a
    company whose own research disagrees with itself must not be applied to
    until the operator resolves it (see truthcv.domain.companyresearch.store.resolve).

    `open_contradictions` only calls `load_all()`, which takes no lock, so
    this is safe to call from inside the screenings lock — it must stay to
    that one unlocked read and take no companyresearch lock of its own,
    since holding one file's lock while acquiring another's is how two
    writers racing in opposite orders deadlock.

    "company_blocked" fires when the company is on the Agents-page blocklist
    (truthcv.domain.agentconfig.store.is_blocked). It reads agent config with
    the unlocked `load()` only and takes no agentconfig lock, for the same
    deadlock reason as above. ``check_blocklist=False`` skips it: that is
    `mark_applied`'s post-submission retire, which must not lose a real
    submission because the company was blocked after the item was claimed.

    ``screenings`` is the caller's already-loaded record list (never re-read
    here); when given, another record for the same posting that is already
    ``applied`` also yields "already_applied".
    """
    if screening.approval == "applied":
        return "already_applied"
    key = posting_dedupe_key(screening.url)
    if key and any(
        o.id != screening.id and o.approval == "applied"
        and posting_dedupe_key(o.url) == key
        for o in screenings or []
    ):
        return "already_applied"
    if _open_contradictions(screening.company):
        return "contradictory_research"
    if check_blocklist and _is_blocked(_agent_config_load(), screening.company):
        return COMPANY_BLOCKED
    return ""


def _retire(screening_id: str, *, refuse_blocked: bool) -> Screening | None:
    """Shared body for mark_applied/claim_for_apply: retire a screening if it
    may be applied to, clearing any run lease it was holding since a retired
    item is no longer anyone's work to do. ``refuse_blocked`` is passed to
    `_apply_refusal` as ``check_blocklist``: True for a claim (before
    submitting), False for `mark_applied` (after submitting).

    Runs under one lock, which is what makes this a claim rather than a
    request when called via `claim_for_apply`: two concurrent callers cannot
    both succeed, so the caller that wins is the only one that may create the
    application row.
    """
    with locked(screenings_path()):
        screenings = load_all()
        screening = next((s for s in screenings if s.id == screening_id), None)
        if screening is None or _apply_refusal(
            screening, screenings, check_blocklist=refuse_blocked
        ):
            return None
        screening.approval = "applied"
        screening.claimed_by_run = ""
        screening.claim_expires_at = ""
        screening.updated_at = _now()
        _write_all(screenings)
        return screening


def mark_applied(screening_id: str) -> Screening | None:
    """Retire an approved item once its application is confirmed.

    No longer unconditional: an item whose company has an open research
    contradiction is refused here too, since the agent's own path must not
    be able to route around the same guard the REST route enforces. It
    remains unconditional with respect to *claims*: this never refuses an
    item because a different run (or no run) claimed it, because it is
    called after the ledger row is already written
    (truthcv/adapters/mcp/tools_ledger.py's record_application) — refusing here would
    lose a real submission that has already happened in the world. For the
    same reason it never refuses a blocklisted company: the operator may
    block a company after a run claimed its item, and the submission that
    run then makes must still retire the screening as 'applied'.

    Shares its implementation with `claim_for_apply` (see `_retire`) so the
    two call paths cannot silently fork.
    """
    return _retire(screening_id, refuse_blocked=False)


def claim_for_apply(screening_id: str) -> Screening | None:
    """Atomically retire a screening, but only if it may be applied to.

    Returns the record on success, or None if it does not exist, was already
    ``applied``, its company has an open research contradiction, or its
    company is on the blocklist (see `_apply_refusal`). The check and the write happen under one lock, which
    is what makes it a claim rather than a request: two concurrent callers
    cannot both succeed, so the caller that wins is the only one that may
    create the application row.

    Shares its implementation with `mark_applied` (see `_retire`) so the two
    call paths cannot silently fork.
    """
    return _retire(screening_id, refuse_blocked=True)


def _claim_is_live(screening: Screening, now: str) -> bool:
    """True when `screening` is currently held by a run whose lease has not
    expired yet. An empty claimed_by_run, or a claim_expires_at at or before
    `now`, is not live — it is unclaimed and reclaimable."""
    if not screening.claimed_by_run or not screening.claim_expires_at:
        return False
    return screening.claim_expires_at > now


def claim_for_run(screening_id: str, run_id: str, lease_seconds: int) -> Screening | None:
    """Hand a screening's work to `run_id` for `lease_seconds`.

    Refuses (returns None) when the item's company is blocked (see
    `_apply_refusal`), or when the item is currently, live-leased to a
    DIFFERENT run — an expired claim is reclaimable, which is what lets a
    crashed run's work return to the queue for the next run rather than
    being stranded forever. Claiming the same item again for the same
    run_id simply refreshes the lease.
    """
    with locked(screenings_path()):
        screenings = load_all()
        screening = next((s for s in screenings if s.id == screening_id), None)
        if screening is None or _apply_refusal(screening, screenings) == COMPANY_BLOCKED:
            return None
        now = _now()
        if _claim_is_live(screening, now) and screening.claimed_by_run != run_id:
            return None
        screening.claimed_by_run = run_id
        screening.claim_expires_at = (
            datetime.now(timezone.utc) + timedelta(seconds=lease_seconds)
        ).isoformat()
        screening.updated_at = now
        _write_all(screenings)
        return screening


def _mutate(screening_id: str, apply, guard=None) -> Screening | None:
    """Load, mutate one record outside EDITABLE, stamp, and write back.

    ``guard(screening, all_records)``, if given, runs inside the lock before
    ``apply`` and may raise to refuse the write.
    """
    with locked(screenings_path()):
        screenings = load_all()
        screening = next((s for s in screenings if s.id == screening_id), None)
        if screening is None:
            return None
        if guard is not None:
            guard(screening, screenings)
        apply(screening)
        screening.updated_at = _now()
        _write_all(screenings)
    return screening


def _apply_editable(screening: Screening, fields: dict) -> None:
    """Copy only whitelisted fields.

    run_id is write-once: it is the durable record of which agent run produced
    this screening, and the run's derived coverage counters are computed from
    it, so a later edit must not reassign or blank it once it is set.
    """
    for key in Screening.EDITABLE:
        if key not in fields or fields[key] is None:
            continue
        if key == "run_id" and screening.run_id:
            continue
        setattr(screening, key, fields[key])
