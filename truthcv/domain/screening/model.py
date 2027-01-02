"""Data shape for a job screening record.

A Screening records the outcome of evaluating one job posting against the
user's criteria: whether it was rejected, passed, or deferred, and — for a
rejection — which criterion it failed and why. ``cooldown_expires`` lets a
rejected posting be skipped on re-encounter until the cooldown lapses.
"""

from __future__ import annotations

from dataclasses import dataclass, fields as _dataclass_fields

VERDICT_VALUES = ("rejected", "passed", "deferred")

# A posting the agent could not read at all — 403, login wall, dead link,
# expired listing — is not a verdict on its merits. ``""`` means "no blocker".
BLOCKER_VALUES = ("", "login_required", "unreadable", "not_found", "expired")

# Structured reasons an approved application could not be submitted.
# Non-empty values hold the item from blind automatic retries until the
# operator intervenes (sign-in, CAPTCHA/bot verification, or manual input).
HOLDING_APPLY_BLOCKERS = ("login_required", "captcha_required", "needs_input")
APPLY_BLOCKER_VALUES = ("", *HOLDING_APPLY_BLOCKERS)


def validate_verdict(verdict: str, blocker: str = "") -> str:
    """Return the verdict lowercased, or raise ``ValueError`` if not a known one.

    ``store.create`` routes a record into the operator's approval queue by
    comparing this value against ``"deferred"``/``"passed"``, so an unrecognised
    or empty verdict does not fail loudly — it silently produces a record the
    operator never sees. Checked at the agent's boundary rather than in the
    store, which stays lenient for the legacy importer.

    A verdict is normally required, but a posting the agent could not read has
    no merits to judge — passing a non-empty ``blocker`` allows an empty
    verdict in that one case. It is a ValueError for both to be empty, and an
    unrecognised non-empty verdict is always rejected regardless of blocker.
    """
    cleaned = verdict.strip().casefold() if isinstance(verdict, str) else ""
    has_blocker = bool(blocker.strip()) if isinstance(blocker, str) else False
    if not cleaned:
        if has_blocker:
            return ""
        raise ValueError(
            "A verdict is required — without one the screening never reaches "
            f"the operator's approval queue. Use one of: {', '.join(VERDICT_VALUES)}, "
            "or supply a screening_blocker if the posting could not be read."
        )
    if cleaned not in VERDICT_VALUES:
        raise ValueError(
            f"Unknown verdict {verdict!r}. Use one of: {', '.join(VERDICT_VALUES)}."
        )
    return cleaned


def validate_blocker(value: str) -> str:
    """Return the blocker lowercased, or raise ``ValueError`` if not a known one.

    Mirrors ``validate_verdict``'s normalisation. An empty string is a valid
    value meaning "no blocker".
    """
    cleaned = value.strip().casefold() if isinstance(value, str) else ""
    if cleaned not in BLOCKER_VALUES:
        raise ValueError(
            f"Unknown blocker {value!r}. Use one of: {', '.join(BLOCKER_VALUES)}."
        )
    return cleaned


def validate_apply_blocker(value: str) -> str:
    """Return the apply blocker lowercased, or raise ``ValueError`` if unknown.

    Checked at the agent MCP boundary rather than in the store so legacy rows
    stay readable while typos from agent tool calls fail loudly.
    """
    cleaned = value.strip().casefold() if isinstance(value, str) else ""
    if cleaned not in APPLY_BLOCKER_VALUES:
        raise ValueError(
            f"Unknown apply blocker {value!r}. "
            f"Use one of: {', '.join(APPLY_BLOCKER_VALUES)}."
        )
    return cleaned


APPROVAL_VALUES = ("", "pending", "approved", "rejected", "applied")
SOURCE_VALUES = ("agent", "imported", "manual")


@dataclass
class Screening:
    """One screening decision for a job posting."""

    id: str = ""
    company: str = ""
    role: str = ""
    url: str = ""
    screened_date: str = ""
    verdict: str = ""
    failing_criterion: str = ""
    reason: str = ""
    cooldown_expires: str = ""
    source: str = ""
    # The posting as the agent read it. Stored because the operator drafts the
    # letter from it later, in the app, long after the run that found it — and
    # several of these boards cannot be re-fetched at all.
    posting_text: str = ""
    # The employer's publication date, best-effort: many boards publish none.
    # Empty means unknown and is never inferred. `screened_date` is the date
    # this posting was found, which is a different thing: record_screening
    # stamps it with today's UTC date when the caller omits it, so only
    # imported/legacy records may legitimately hold ''.
    posted_date: str = ""
    # The JobProfile name whose criteria this posting was screened against —
    # the evidence trail for `failing_criterion`/`reason` when either names a
    # criteria.py check, so the operator can see which profile produced them.
    profile: str = ""
    # The posting's own stated remote arrangement, as the agent read it. See
    # truthcv.domain.screening.criteria.REMOTE_ARRANGEMENT_VALUES: "" means not supplied,
    # "unstated" means the agent looked and the posting did not say.
    remote_arrangement: str = ""
    # Every language the posting requires, comma-separated free text (e.g.
    # "German, English"). "" means the posting states none. The agent reports
    # the posting's own language when the posting is written in a
    # non-working language and does not say otherwise.
    language_requirement: str = ""
    # Highest salary figure the posting states, free text (e.g. "80k",
    # "€70,000-90,000"). "" means the posting states no salary — never
    # inferred.
    salary_stated: str = ""
    # The employment country/location the posting states, free text. ""
    # means the posting states none.
    employment_country_stated: str = ""
    # The work location the posting states, free text (e.g. "Karlsruhe,
    # Baden-Württemberg"). "" means the posting states none; checked against
    # the shared location rules for hybrid/on-site postings.
    location_stated: str = ""
    # The role type (e.g. "contract", "agency") the posting states, free
    # text. "" means the posting states none.
    role_type_stated: str = ""
    # The posting's own stated EOR/PEO requirement. See
    # truthcv.domain.screening.criteria.EOR_STATED_VALUES: "" means not supplied,
    # "unstated" means the agent looked and the posting did not say.
    eor_stated: str = ""
    # Approval state. Deliberately absent from EDITABLE: that tuple is what
    # store.create()/update() copy from caller-supplied fields, and the agent's
    # record_screening(**fields) reaches create() directly. Listing these there
    # would let the agent approve its own applications. They are written only by
    # set_approval / record_apply_failure / mark_applied.
    approval: str = ""
    apply_attempts: int = 0
    apply_error: str = ""
    # The operator emptied this rejection from the Rejected list. The record
    # stays stored, so the posting is still blocked and keeps its cooldown; only
    # the list hides it. Like approval, NOT in EDITABLE: written only by
    # store.clear_rejected, and reset by set_approval to a non-rejected state.
    rejection_cleared: bool = False
    # Why the application could not be completed, when the reason is one the
    # app can act on rather than only display. Empty, or one of
    # HOLDING_APPLY_BLOCKERS ("login_required", "captcha_required",
    # "needs_input"). `apply_error` stays the human-readable detail; the
    # sign-in queue filters strictly on "login_required".
    apply_blocker: str = ""
    # The page the operator should sign in at, recorded alongside the blocker.
    signin_url: str = ""
    # Why the agent could not read the posting at all (see BLOCKER_VALUES),
    # distinct from apply_blocker above: apply_blocker describes a failure to
    # *submit* an application the agent did read and screen; screening_blocker
    # describes a posting the agent never got to evaluate in the first place.
    # Unlike apply_blocker/signin_url, this one IS in EDITABLE below — it is
    # the agent's own honest report of "I could not read this", made at
    # record_screening time, not a grant of approval or a routing decision.
    screening_blocker: str = ""
    # Consecutive unread-blocker attempts (not_found/expired/unreadable) on
    # this posting. Managed solely by store.create_or_get (NOT in EDITABLE):
    # once a posting hits MAX_UNREAD_RETRIES consecutive unreadable failures it
    # stops being retried forever on every run.
    unread_attempts: int = 0
    # Lease state: which run currently holds this item and until when. Set
    # only by get_approved_applications' hand-out (truthcv.domain.screening.store.claim_for_run)
    # and cleared on release/retire — like approval, this is NOT in EDITABLE,
    # because a claim is granted by the hand-out call, not something the agent
    # is entitled to patch onto its own record. An expired claim_expires_at
    # means the item is unclaimed and reclaimable by another run.
    claimed_by_run: str = ""
    claim_expires_at: str = ""
    # The run that PRODUCED this screening — the opposite of claimed_by_run
    # above in lifetime. claimed_by_run is an ephemeral lease, cleared on
    # release and by store._retire; run_id is written once at record time and
    # must never be cleared, because it is the evidence the run record's
    # coverage counters are derived from (truthcv/domain/runs/derive.py). Empty means the
    # record belongs to no run (manual entry, or the historical import).
    run_id: str = ""
    created_at: str = ""
    updated_at: str = ""

    # Fields a client may set directly on create/update.
    EDITABLE = (
        "company",
        "role",
        "url",
        "screened_date",
        "verdict",
        "failing_criterion",
        "reason",
        "cooldown_expires",
        "source",
        "posting_text",
        "posted_date",
        "profile",
        "remote_arrangement",
        "language_requirement",
        "salary_stated",
        "employment_country_stated",
        "location_stated",
        "role_type_stated",
        "eor_stated",
        "screening_blocker",
        # Which run produced this record. Editable so record_screening's
        # create() call can persist it; only ever set, never cleared.
        "run_id",
    )

    @classmethod
    def from_dict(cls, raw: dict) -> "Screening":
        return cls(**{k: raw[k] for k in _SCREENING_FIELDS if k in raw})

    def to_dict(self) -> dict:
        return dict(self.__dict__)


_SCREENING_FIELDS = frozenset(f.name for f in _dataclass_fields(Screening))


def new_id() -> str:
    """Short, filename-safe screening id."""
    import uuid

    return uuid.uuid4().hex[:12]
