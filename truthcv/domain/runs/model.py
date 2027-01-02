"""Data shape for one agent run record.

A RunRecord is the durable, honest account of one execution of the
unattended job-application agent: when it started and finished, how it
ended, and how much of the work it actually covered. It exists so a run
that stops early — crash, cap reached, cancelled — leaves behind a truthful
summary instead of silence. Modelled on truthcv/domain/screening/model.py.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field

STATUS_VALUES = ("running", "completed", "cancelled", "failed")


def validate_status(status: str) -> str:
    """Return the status lowercased, or raise ``ValueError`` if not a known one."""
    cleaned = status.strip().casefold() if isinstance(status, str) else ""
    if cleaned not in STATUS_VALUES:
        raise ValueError(
            f"Unknown run status {status!r}. Use one of: {', '.join(STATUS_VALUES)}."
        )
    return cleaned


@dataclass
class RunRecord:
    """One execution of the unattended job-application agent."""

    # The run's identity, minted by the supervisor and threaded through every
    # tool call the agent makes during this run.
    id: str = ""
    # UTC ISO-8601 timestamp of when the run began.
    started_at: str = ""
    # UTC ISO-8601 timestamp of the latest liveness heartbeat from the owning
    # supervisor; empty until the first heartbeat (or on legacy records).
    last_heartbeat_at: str = ""
    # UTC ISO-8601 timestamp of when the run ended; empty while still running.
    finished_at: str = ""
    # One of STATUS_VALUES: "running" until finish() is called.
    status: str = ""
    # What started this run: e.g. "scheduled" or "manual".
    trigger: str = ""
    # The per-run application cap in effect, resolved at start (0 = uncapped).
    apply_cap: int = 0
    # How many postings the agent looked at this run.
    postings_seen: int = 0
    # How many screening records the agent wrote this run.
    screenings_recorded: int = 0
    # How many postings the agent could not read (screening_blocker set).
    blocked_count: int = 0
    # How many applications were actually submitted this run.
    applications_submitted: int = 0
    # How many of this run's screenings landed in the operator's approval
    # queue (approval == "pending") — the outcome that matters for a SEMI-AUTO
    # run, which submits nothing by design and so would otherwise have no
    # number describing what it achieved.
    queued_for_approval: int = 0
    # Submissions that arrived for an item this run had not claimed — flagged,
    # never refused, because the form was already submitted in the real world.
    over_cap_writes: int = 0
    # The coverage answer: where a partial run stopped, in the agent's own
    # words (e.g. "apply cap reached", "browser session died"). Empty for a
    # run that completed normally.
    stopped_reason: str = ""
    # Per-item failures that did not fail the run: one screening save/screen
    # error, one apply session that did not finish. Absent from older records,
    # which from_dict's known-field filter loads as 0.
    items_failed: int = 0
    # Full per-item error text for those failures (capped by truthcv/domain/runs/store.py).
    # Absent from older records, which load as [].
    item_errors: list[str] = field(default_factory=list)
    # Free-text note the agent can leave via record_run_note.
    note: str = ""
    # Per-source discovery coverage: what the agent actually searched this run,
    # not just what it found. Each entry is a dict shaped like:
    #   {"channel": "feed"|"direct"|"dork", "board": str,
    #    "status": "searched"|"empty"|"login_walled"|"blocked"|"extraction_failed"|"skipped"|"deferred",
    #    "postings_found": int, "reason": str, "tier": "api"|"harvest"|"llm"|""}
    # so a run that skipped or was blocked from a source leaves that fact
    # behind instead of just an absence of postings from it. "empty" means the
    # search ran and genuinely matched nothing; "blocked" means the board or
    # query was reachable but the results could not be read (CAPTCHA, consent
    # interstitial, bot wall) — the two must never be conflated. "tier" records
    # which extraction tier produced the postings and is "" when not
    # applicable; a record stored before "tier" existed loads with it absent
    # from the dict, which callers must treat the same as "".
    discovery_coverage: list[dict] = field(default_factory=list)
    # Set when finish_run was refused once because discovery coverage looked
    # incomplete (see truthcv/adapters/mcp/tools_runs.py's shortfall check), so a
    # second finish_run call is allowed through unconditionally rather than
    # refusing forever. Defaults False and is absent from records written
    # before this field existed, which from_dict's known-field filter loads
    # the same as False.
    finish_refused: bool = False
    # How many times finish_run has been refused for this run. Paired with
    # finish_refused (which only says "at least once") so a harness-aware
    # caller passing turns_remaining can compare against a small cap
    # (_MAX_FINISH_REFUSALS in truthcv/adapters/mcp/tools_runs.py) instead of the
    # all-or-nothing one-shot guard. Absent from records written before this
    # field existed, which from_dict's known-field filter loads as 0.
    finish_refusals: int = 0
    # Per-channel refusal counts for finish_phase (truthcv/adapters/mcp/tools_runs.py),
    # keyed by "feed"/"direct"/"dork". finish_phase never touches run status,
    # so it tracks its own refusal count separately from finish_refusals
    # rather than sharing it. Defaults {} and absent from records written
    # before this field existed, which from_dict's known-field filter loads
    # the same as {}.
    phase_refusals: dict = field(default_factory=dict)
    # Per-source outcome funnel reported by the agent (record_source_funnel):
    # rows {source, channel, postings_seen, previously_screened, not_a_posting,
    # duplicate, failed, for_review, rejected, blocked}. A run-time snapshot.
    # Absent from older records, which load as [] (the API then falls back to
    # grouping screenings by host).
    source_funnel: list[dict] = field(default_factory=list)
    # The same counts over UNIQUE URLs across all sources. Absent -> {}.
    funnel_totals: dict = field(default_factory=dict)
    # Names of sources whose row does not add up (postings_seen != sum of the
    # outcome columns), computed server-side. Absent -> [].
    funnel_mismatches: list[str] = field(default_factory=list)
    # True when the per-run URL ledger (truthcv/domain/runs/url_ledger.py) hit its cap and
    # dropped entries; the counts above stay complete. Absent -> False.
    url_ledger_truncated: bool = False

    @classmethod
    def from_dict(cls, raw: dict) -> "RunRecord":
        known = {f for f in cls.__dataclass_fields__}
        values = {k: raw[k] for k in known if k in raw}
        return cls(**values)

    def to_dict(self) -> dict:
        return asdict(self)


def new_id() -> str:
    """Short, filename-safe run id."""
    import uuid

    return uuid.uuid4().hex[:12]
