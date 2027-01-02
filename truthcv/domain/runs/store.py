"""Persistence for agent run records against the ./data volume.

Mirrors truthcv/domain/screening/store.py: one JSON file on the shared data volume. Every
mutator runs its whole load-modify-write inside ``datafile.locked`` for the
same reason screenings do — the API and the agent's MCP tools can both touch
this file, and an unguarded load-modify-write silently drops one writer's
change.

Deliberately NOT modelled on truthcv/domain/agentconfig/store.py, which hand-rolls its own
write and takes no lock: a run record is written far more often (every tool
call bumps a counter) and losing one silently is exactly the failure mode
this store exists to avoid.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from truthcv.infra.storage import atomic_write_text, locked
from truthcv.infra.storage import data_dir

from .model import RunRecord, new_id, validate_status

# Keep only the most recent N run records; older ones are dropped on write so
# runs.json cannot grow without bound over the life of the deployment.
_MAX_RECORDS = 200

# Caps on per-item error detail stored on a finished run.
MAX_ITEM_ERRORS = 100
MAX_ITEM_ERROR_CHARS = 2000

# Seconds without a liveness heartbeat before a "running" record is considered
# dead (6x the supervisor's 30-second heartbeat interval, giving ample room for
# app restarts and transient network blips without leaving dead runs stuck).
DEFAULT_HEARTBEAT_STALE_SECONDS = 180
STALE_HEARTBEAT_REASON = "orphaned (heartbeat timed out)"


def runs_path() -> Path:
    return data_dir() / "runs.json"


def _now() -> str:
    """UTC ISO-8601 timestamp; single source so started/finished stay consistent."""
    return datetime.now(timezone.utc).isoformat()


def load_all() -> list[RunRecord]:
    """Every run record; empty list if the file is missing or invalid.

    Fails safe on a malformed file (returns []) so a hand-edited or partially
    written JSON never crashes the app on startup.
    """
    p = runs_path()
    if not p.exists():
        return []
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return []
    if not isinstance(raw, list):
        return []
    return [RunRecord.from_dict(item) for item in raw if isinstance(item, dict)]


def _write_all(runs: list[RunRecord]) -> None:
    """Persist the full list to runs.json.

    Callers must already hold ``locked(runs_path())`` — this writes the list
    it is given and does no reconciliation, so an unguarded caller overwrites
    whatever another writer stored since it loaded. Retention (most recent
    ``_MAX_RECORDS``) is enforced here so every write path gets it for free.
    """
    trimmed = sorted(runs, key=lambda r: r.started_at)[-_MAX_RECORDS:]
    atomic_write_text(
        runs_path(),
        json.dumps([r.to_dict() for r in trimmed], indent=2, ensure_ascii=False),
    )


def get(run_id: str) -> RunRecord | None:
    """The run record with this id, or None."""
    return next((r for r in load_all() if r.id == run_id), None)


def list_recent(limit: int = 50, offset: int = 0) -> list[RunRecord]:
    """One page of the most recently started runs, newest first.

    ``offset`` skips that many of the newest runs before the page starts, so
    the caller can page backwards through history. It is applied BEFORE the
    limit, and an offset past the end yields an empty list rather than an
    error — a page that no longer exists (runs were pruned, or the caller held
    a stale page number) is an empty page, not a failure.

    ``limit`` of 0 or less still means "no limit", which is what the callers
    that want the whole history rely on.
    """
    runs = sorted(load_all(), key=lambda r: r.started_at, reverse=True)
    if offset > 0:
        runs = runs[offset:]
    if limit and limit > 0:
        return runs[:limit]
    return runs


def count() -> int:
    """How many runs are currently retained.

    Not "how many have ever run": `_write_all` keeps only the newest
    `_MAX_RECORDS`, so this counts what is on the volume now.

    Separate from list_recent because a paginated caller needs the total to
    know how many pages there are, and deriving it from a page is impossible
    once the page is capped. A caller that needs the page and the total to
    describe the same file should use `list_page`, which reads once.
    """
    return len(load_all())


def list_page(limit: int = 50, offset: int = 0) -> tuple[list[RunRecord], int]:
    """One page of runs and the total they were drawn from, from ONE read.

    `list_recent` followed by `count` reads runs.json twice, and a run can be
    recorded between the two: the response then pairs a page with a total that
    describes a different file, and reports an older run as newly hidden. One
    read cannot disagree with itself.
    """
    runs = sorted(load_all(), key=lambda r: r.started_at, reverse=True)
    total = len(runs)
    if offset > 0:
        runs = runs[offset:]
    if limit and limit > 0:
        runs = runs[:limit]
    return runs, total


def start(run_id: str, trigger: str = "", apply_cap: int = 0) -> RunRecord:
    """Begin a run record. Idempotent: starting an id that already exists
    returns the existing record unchanged rather than resetting it — a
    forgetful agent calling start_run twice must not lose the first call's
    coverage counters.
    """
    with locked(runs_path()):
        runs = load_all()
        existing = next((r for r in runs if r.id == run_id), None)
        if existing is not None:
            return existing
        record = RunRecord(
            id=run_id or new_id(),
            started_at=_now(),
            status="running",
            trigger=trigger,
            apply_cap=apply_cap,
        )
        runs.append(record)
        _write_all(runs)
        return record


def bump(run_id: str, **counters: int) -> RunRecord | None:
    """Add each keyword's value to the same-named counter field on the run.

    Unknown counter names are ignored rather than raising: this is called
    from best-effort tool code, and a typo here must not be able to fail a
    run.
    """
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        for key, delta in counters.items():
            if hasattr(record, key) and isinstance(getattr(record, key), int):
                setattr(record, key, getattr(record, key) + int(delta))
        _write_all(runs)
        return record


def set_note(run_id: str, note: str) -> RunRecord | None:
    """Set (overwrite) the run's free-text note."""
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        record.note = note
        _write_all(runs)
        return record


def append_note(run_id: str, text: str) -> RunRecord | None:
    """Append ``text`` to the run's free-text note under the same lock as the
    read, joined with the existing note by a newline (matching the separator
    finish_phase used to build up when it did the read-modify-write itself).
    Doing the read and the write outside the lock let two concurrent appends
    both read the same starting note and one clobber the other; this makes
    the whole read-modify-write atomic."""
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        record.note = f"{record.note}\n{text}" if record.note else text
        _write_all(runs)
        return record


def mark_finish_refused(run_id: str) -> RunRecord | None:
    """Mark that finish_run was refused once for incomplete discovery
    coverage: sets ``finish_refused`` and increments ``finish_refusals``
    under the same lock. The legacy one-shot guard only reads
    ``finish_refused`` (a second call is let through unconditionally); the
    harness-aware guard reads ``finish_refusals`` against a small cap."""
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        record.finish_refused = True
        record.finish_refusals += 1
        _write_all(runs)
        return record


def record_phase_refusal(run_id: str, channel: str) -> RunRecord | None:
    """Increment the per-channel refusal count for finish_phase, under the
    same lock every other mutator uses. Never touches ``status`` or
    ``finish_refused``/``finish_refusals`` — finish_phase is deliberately
    non-terminal and tracks its own count.
    """
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        record.phase_refusals[channel] = record.phase_refusals.get(channel, 0) + 1
        _write_all(runs)
        return record


def add_discovery_coverage(run_id: str, entry: dict) -> RunRecord | None:
    """Append one discovery-coverage entry to the run's record, in call
    order. A genuine second pass over the same (channel, board) — with
    different status/counts — is its own distinct entry; only an exact
    duplicate of the immediately preceding entry is collapsed (not
    appended again) — that is a retry re-send, whereas a later pass that
    happens to repeat an earlier pass's exact values stays distinct."""
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        if not record.discovery_coverage or record.discovery_coverage[-1] != entry:
            record.discovery_coverage.append(entry)
        _write_all(runs)
        return record


def set_source_funnel(
    run_id: str,
    rows: list[dict],
    totals: dict,
    mismatches: list[str],
    truncated: bool,
) -> RunRecord | None:
    """Replace the run's per-source funnel snapshot under the store lock.

    Replaces, never merges: a later report from the agent is the whole truth.
    """
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        record.source_funnel = rows
        record.funnel_totals = totals
        record.funnel_mismatches = mismatches
        record.url_ledger_truncated = bool(truncated)
        _write_all(runs)
        return record


def _parse_iso(ts: str) -> datetime | None:
    """Parse an ISO-8601 timestamp to UTC-aware datetime, or None if invalid."""
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts)
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _has_fresh_heartbeat(
    record: RunRecord, now_dt: datetime, stale_after_seconds: int
) -> bool:
    """True when ``record`` has an explicit heartbeat newer than the stale window."""
    hb = _parse_iso(record.last_heartbeat_at)
    if hb is None:
        return False
    return (now_dt - hb).total_seconds() < stale_after_seconds


def _is_stale_running(
    record: RunRecord, now_dt: datetime, stale_after_seconds: int
) -> bool:
    """True when a running record's last activity is at or past the stale cutoff."""
    if record.status != "running":
        return False
    ref = _parse_iso(record.last_heartbeat_at or record.started_at)
    if ref is None:
        return True
    return (now_dt - ref).total_seconds() >= stale_after_seconds


def _last_seen_at(record: RunRecord, fallback_iso: str) -> str:
    """Best known liveness instant so orphaned runs do not show reconcile time."""
    return record.last_heartbeat_at or record.started_at or fallback_iso


def heartbeat(run_id: str) -> RunRecord | None:
    """Record a liveness heartbeat for ``run_id`` while it is still running.

    Returns None when the run does not exist or has already reached a terminal
    status so a late heartbeat racing a finish never revives a closed record.
    """
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None or record.status != "running":
            return None
        record.last_heartbeat_at = _now()
        _write_all(runs)
        return record


def finish_if_running(
    run_id: str,
    status: str = "failed",
    stopped_reason: str = "",
) -> RunRecord | None:
    """Close out a run record only while it is still ``running``.

    The host side (agent/supervisor.js) closes every run out when the child
    exits, so a run that died before the model could call ``finish_run`` still
    ends with an honest status instead of sitting at "running" forever. But the
    model's own ``finish_run`` is the better account when it happened — it names
    where the run actually stopped — so this must never overwrite a record that
    already reached a terminal status. Returns None when there is no such record
    or it is already finished; both are no-ops, not errors.
    """
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None or record.status != "running":
            return None
        record.status = validate_status(status)
        record.finished_at = _now()
        record.stopped_reason = stopped_reason
        _write_all(runs)
        return record


def close_orphaned(
    except_run_id: str | None = None,
    stopped_reason: str = "orphaned",
    stale_after_seconds: int = DEFAULT_HEARTBEAT_STALE_SECONDS,
    now: datetime | None = None,
) -> list[RunRecord]:
    """Mark unowned ``running`` records as failed after a restart.

    Spares ``except_run_id`` (the run the primary supervisor reports owning)
    AND any running record with a fresh explicit ``last_heartbeat_at`` (such as
    a live foreign ``RUN_ONCE=1`` container). Stamps ``finished_at`` to the
    run's last known activity rather than reconcile time so a run orphaned days
    earlier does not render as a multi-day run.
    """
    now_dt = now or datetime.now(timezone.utc)
    now_iso = now_dt.isoformat()
    with locked(runs_path()):
        runs = load_all()
        closed = [
            r
            for r in runs
            if r.status == "running"
            and r.id != except_run_id
            and not _has_fresh_heartbeat(r, now_dt, stale_after_seconds)
        ]
        for record in closed:
            record.status = validate_status("failed")
            record.finished_at = _last_seen_at(record, now_iso)
            record.stopped_reason = stopped_reason
        if closed:
            _write_all(runs)
        return closed


def close_stale_heartbeats(
    stale_after_seconds: int = DEFAULT_HEARTBEAT_STALE_SECONDS,
    except_run_id: str | None = None,
    stopped_reason: str = STALE_HEARTBEAT_REASON,
    now: datetime | None = None,
) -> list[RunRecord]:
    """Close ``running`` records whose heartbeat (or start time) has gone stale.

    Covers hard crashes (SIGKILL/OOM) where the supervisor dies without firing
    SIGTERM shutdown, as well as foreign ``RUN_ONCE=1`` containers that die
    mid-run, without requiring an app restart or a boot-timestamp cutoff.
    """
    if stale_after_seconds <= 0:
        raise ValueError("stale_after_seconds must be positive")
    now_dt = now or datetime.now(timezone.utc)
    now_iso = now_dt.isoformat()
    # Fast read avoids acquiring the file lock when no running record is stale.
    if not any(
        r.id != except_run_id and _is_stale_running(r, now_dt, stale_after_seconds)
        for r in load_all()
    ):
        return []
    with locked(runs_path()):
        runs = load_all()
        closed = [
            r
            for r in runs
            if r.id != except_run_id and _is_stale_running(r, now_dt, stale_after_seconds)
        ]
        for record in closed:
            record.status = validate_status("failed")
            record.finished_at = _last_seen_at(record, now_iso)
            record.stopped_reason = stopped_reason
        if closed:
            _write_all(runs)
        return closed


def finish(
    run_id: str,
    status: str = "completed",
    stopped_reason: str = "",
    note: str = "",
    items_failed: int = 0,
    item_errors: list[str] | None = None,
) -> RunRecord | None:
    """Close out a run record with its terminal status and coverage answer."""
    with locked(runs_path()):
        runs = load_all()
        record = next((r for r in runs if r.id == run_id), None)
        if record is None:
            return None
        record.status = validate_status(status)
        record.finished_at = _now()
        record.stopped_reason = stopped_reason
        if note:
            record.note = note
        # Only overwrite when reported: a later finish call that omits them
        # (e.g. a status correction) must not erase recorded failures.
        if items_failed or item_errors:
            record.items_failed = max(0, int(items_failed))
            record.item_errors = [
                str(e)[:MAX_ITEM_ERROR_CHARS]
                for e in (item_errors or [])[:MAX_ITEM_ERRORS]
            ]
        _write_all(runs)
        return record
