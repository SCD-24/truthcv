"""truthcv/domain/runs/store.py: lifecycle, retention, corruption-safety, and lock safety."""

from __future__ import annotations

import json
import threading

from truthcv.domain.runs import store
from truthcv.adapters.mcp import tools_runs


def test_start_bump_finish_lifecycle(data_dir):
    record = store.start("run-1", trigger="scheduled", apply_cap=5)
    assert record.status == "running"
    assert record.apply_cap == 5
    assert record.started_at

    bumped = store.bump("run-1", postings_seen=3, screenings_recorded=2)
    assert bumped.postings_seen == 3
    assert bumped.screenings_recorded == 2

    bumped_again = store.bump("run-1", postings_seen=1)
    assert bumped_again.postings_seen == 4

    finished = store.finish("run-1", status="completed", stopped_reason="", note="done")
    assert finished.status == "completed"
    assert finished.finished_at
    assert finished.note == "done"

    fetched = store.get("run-1")
    assert fetched.status == "completed"
    assert fetched.postings_seen == 4


def test_start_is_idempotent(data_dir):
    first = store.start("run-2", trigger="scheduled", apply_cap=5)
    store.bump("run-2", postings_seen=9)
    second = store.start("run-2", trigger="manual", apply_cap=999)
    assert second.postings_seen == 9
    assert second.trigger == "scheduled"
    assert second.apply_cap == 5


def test_list_recent_orders_newest_first_and_honours_limit(data_dir):
    for i in range(5):
        r = store.start(f"run-{i}", trigger="scheduled", apply_cap=0)
        # started_at is identical-ish; force distinct ordering deterministically.
        all_runs = store.load_all()
        for rec in all_runs:
            if rec.id == r.id:
                rec.started_at = f"2024-01-0{i + 1}T00:00:00+00:00"
        store._write_all(all_runs)

    recent = store.list_recent(limit=3)
    assert [r.id for r in recent] == ["run-4", "run-3", "run-2"]


def _dated_runs(count: int) -> None:
    """Record `count` runs with distinct, ascending started_at values."""
    for i in range(count):
        store.start(f"run-{i}", trigger="scheduled", apply_cap=0)
    all_runs = store.load_all()
    by_id = {r.id: r for r in all_runs}
    for i in range(count):
        by_id[f"run-{i}"].started_at = f"2024-01-{i + 1:02d}T00:00:00+00:00"
    store._write_all(all_runs)


def test_offset_pages_backwards_through_history(data_dir):
    _dated_runs(12)
    assert [r.id for r in store.list_recent(limit=5, offset=0)] == [
        "run-11", "run-10", "run-9", "run-8", "run-7",
    ]
    assert [r.id for r in store.list_recent(limit=5, offset=5)] == [
        "run-6", "run-5", "run-4", "run-3", "run-2",
    ]
    # Last page is short, not padded.
    assert [r.id for r in store.list_recent(limit=5, offset=10)] == ["run-1", "run-0"]


def test_pages_do_not_overlap_or_skip(data_dir):
    """The property that matters to a reader paging through: every run appears
    exactly once across the pages, in order."""
    _dated_runs(12)
    seen = []
    for offset in range(0, 12, 5):
        seen.extend(r.id for r in store.list_recent(limit=5, offset=offset))
    assert seen == [f"run-{i}" for i in range(11, -1, -1)]


def test_offset_past_the_end_is_an_empty_page_not_an_error(data_dir):
    _dated_runs(3)
    assert store.list_recent(limit=5, offset=99) == []


def test_offset_is_applied_before_the_limit(data_dir):
    """Applying the limit first would page through the same five runs forever."""
    _dated_runs(12)
    first = store.list_recent(limit=5, offset=0)
    second = store.list_recent(limit=5, offset=5)
    assert not ({r.id for r in first} & {r.id for r in second})


def test_no_limit_still_means_everything(data_dir):
    """Callers that want the whole history pass limit=0; offset must not have
    quietly turned that into a page."""
    _dated_runs(7)
    assert len(store.list_recent(limit=0)) == 7


def test_count_is_the_total_not_a_page(data_dir):
    _dated_runs(12)
    assert store.count() == 12
    assert len(store.list_recent(limit=5)) == 5


def test_retention_caps_at_200_records(data_dir):
    for i in range(210):
        store.start(f"r{i}", trigger="scheduled", apply_cap=0)
    all_runs = store.load_all()
    assert len(all_runs) == 200


def test_missing_file_yields_empty_list(data_dir):
    assert store.load_all() == []


def test_corrupt_file_yields_empty_list(data_dir):
    store.runs_path().parent.mkdir(parents=True, exist_ok=True)
    store.runs_path().write_text("{not json", encoding="utf-8")
    assert store.load_all() == []


def test_non_list_payload_yields_empty_list(data_dir):
    store.runs_path().parent.mkdir(parents=True, exist_ok=True)
    store.runs_path().write_text(json.dumps({"oops": True}), encoding="utf-8")
    assert store.load_all() == []


def test_concurrent_bumps_do_not_lose_a_record(data_dir):
    store.start("race", trigger="scheduled", apply_cap=0)

    def do_bump():
        store.bump("race", postings_seen=1)

    threads = [threading.Thread(target=do_bump) for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert store.get("race").postings_seen == 20


def test_tools_no_op_on_empty_run_id():
    assert tools_runs.start_run(run_id="") == {"recorded": False}
    assert tools_runs.finish_run(run_id="") == {"recorded": False}
    assert tools_runs.record_run_note(run_id="", note="x") == {"recorded": False}
    assert tools_runs.bump_run_counters(run_id="", postings_seen=1) == {"recorded": False}


def test_start_run_tool_is_idempotent(data_dir):
    first = tools_runs.start_run(run_id="run-tool", trigger="scheduled", apply_cap=3)
    assert first["recorded"] is True
    tools_runs.bump_run_counters(run_id="run-tool", postings_seen=5)
    second = tools_runs.start_run(run_id="run-tool", trigger="manual", apply_cap=999)
    assert second["recorded"] is True
    assert second["postings_seen"] == 5
    assert second["apply_cap"] == 3


def test_add_discovery_coverage_appends_and_reloads(data_dir):
    store.start("run-coverage", trigger="scheduled", apply_cap=0)

    first = store.add_discovery_coverage(
        "run-coverage",
        {
            "channel": "feed",
            "board": "indeed",
            "status": "searched",
            "postings_found": 12,
            "reason": "",
        },
    )
    assert first is not None
    assert len(first.discovery_coverage) == 1

    second = store.add_discovery_coverage(
        "run-coverage",
        {
            "channel": "direct",
            "board": "linkedin",
            "status": "login_walled",
            "postings_found": 0,
            "reason": "login required",
        },
    )
    assert second is not None
    assert len(second.discovery_coverage) == 2

    fetched = store.get("run-coverage")
    assert fetched.discovery_coverage == [
        {
            "channel": "feed",
            "board": "indeed",
            "status": "searched",
            "postings_found": 12,
            "reason": "",
        },
        {
            "channel": "direct",
            "board": "linkedin",
            "status": "login_walled",
            "postings_found": 0,
            "reason": "login required",
        },
    ]


def test_add_discovery_coverage_collapses_an_exact_duplicate_retry(data_dir):
    store.start("run-retry", trigger="scheduled", apply_cap=0)

    entry = {
        "channel": "feed",
        "board": "indeed",
        "status": "searched",
        "postings_found": 12,
        "reason": "",
    }
    store.add_discovery_coverage("run-retry", entry)
    second = store.add_discovery_coverage("run-retry", dict(entry))

    assert second is not None
    assert len(second.discovery_coverage) == 1
    assert second.discovery_coverage[0] == entry


def test_add_discovery_coverage_keeps_a_genuine_second_pass_as_a_distinct_entry(data_dir):
    store.start("run-second-pass", trigger="scheduled", apply_cap=0)

    store.add_discovery_coverage(
        "run-second-pass",
        {
            "channel": "feed",
            "board": "indeed",
            "status": "searched",
            "postings_found": 12,
            "reason": "",
        },
    )
    second = store.add_discovery_coverage(
        "run-second-pass",
        {
            "channel": "feed",
            "board": "indeed",
            "status": "blocked",
            "postings_found": 0,
            "reason": "consent interstitial",
        },
    )

    assert second is not None
    assert len(second.discovery_coverage) == 2
    assert second.discovery_coverage == [
        {
            "channel": "feed",
            "board": "indeed",
            "status": "searched",
            "postings_found": 12,
            "reason": "",
        },
        {
            "channel": "feed",
            "board": "indeed",
            "status": "blocked",
            "postings_found": 0,
            "reason": "consent interstitial",
        },
    ]


def test_add_discovery_coverage_keeps_a_later_pass_repeating_earlier_values_distinct(data_dir):
    store.start("run-repeat-values", trigger="scheduled", apply_cap=0)

    entry = {
        "channel": "feed",
        "board": "indeed",
        "status": "searched",
        "postings_found": 12,
        "reason": "",
    }
    store.add_discovery_coverage("run-repeat-values", dict(entry))
    store.add_discovery_coverage(
        "run-repeat-values",
        {
            "channel": "feed",
            "board": "indeed",
            "status": "blocked",
            "postings_found": 0,
            "reason": "consent interstitial",
        },
    )
    third = store.add_discovery_coverage("run-repeat-values", dict(entry))

    assert third is not None
    assert len(third.discovery_coverage) == 3
    assert third.discovery_coverage[0] == entry
    assert third.discovery_coverage[2] == entry


def test_add_discovery_coverage_keeps_same_board_on_different_channels_separate(data_dir):
    store.start("run-multi-channel", trigger="scheduled", apply_cap=0)

    store.add_discovery_coverage(
        "run-multi-channel",
        {"channel": "feed", "board": "indeed", "status": "searched", "postings_found": 12, "reason": ""},
    )
    second = store.add_discovery_coverage(
        "run-multi-channel",
        {"channel": "direct", "board": "indeed", "status": "searched", "postings_found": 5, "reason": ""},
    )

    assert second is not None
    assert len(second.discovery_coverage) == 2
    assert [e["channel"] for e in second.discovery_coverage] == ["feed", "direct"]


def test_add_discovery_coverage_appends_distinct_boards_in_order(data_dir):
    store.start("run-distinct-boards", trigger="scheduled", apply_cap=0)

    store.add_discovery_coverage(
        "run-distinct-boards",
        {"channel": "feed", "board": "indeed", "status": "searched", "postings_found": 12, "reason": ""},
    )
    second = store.add_discovery_coverage(
        "run-distinct-boards",
        {"channel": "direct", "board": "linkedin", "status": "login_walled", "postings_found": 0, "reason": "login required"},
    )

    assert second is not None
    assert [e["board"] for e in second.discovery_coverage] == ["indeed", "linkedin"]


def test_add_discovery_coverage_is_a_no_op_for_an_unknown_run(data_dir):
    assert store.add_discovery_coverage("never-started", {"channel": "feed"}) is None


def test_record_discovery_coverage_accepts_extraction_failed_status(data_dir):
    """"extraction_failed" (board reachable and not walled, but harvest could
    not extract or read its results) is distinct from both "empty" and
    "blocked", and round-trips through the store on read."""
    tools_runs.start_run(run_id="run-extraction-failed", trigger="scheduled")

    result = tools_runs.record_discovery_coverage(
        run_id="run-extraction-failed",
        channel="direct",
        board="greenhouse",
        status="extraction_failed",
        postings_found=0,
        reason="extraction matched nothing without zero-result evidence",
    )

    assert result["recorded"] is True
    entry = store.get("run-extraction-failed").discovery_coverage[0]
    assert entry["status"] == "extraction_failed"


def test_record_discovery_coverage_rejects_an_unknown_status(data_dir):
    tools_runs.start_run(run_id="run-bad-status", trigger="scheduled")

    result = tools_runs.record_discovery_coverage(
        run_id="run-bad-status",
        channel="direct",
        board="greenhouse",
        status="not_a_real_status",
    )

    assert result == {"recorded": False}
    assert store.get("run-bad-status").discovery_coverage == []


def test_record_discovery_coverage_accepts_blocked_status_and_tier(data_dir):
    """"blocked" (reachable but unreadable — CAPTCHA, consent wall, bot check)
    is distinct from "empty" (ran and genuinely matched nothing), and the tier
    that produced the postings is stored alongside it."""
    tools_runs.start_run(run_id="run-blocked", trigger="scheduled")

    result = tools_runs.record_discovery_coverage(
        run_id="run-blocked",
        channel="dork",
        board="glassdoor",
        status="blocked",
        postings_found=0,
        reason="consent interstitial",
        tier="harvest",
    )

    assert result["recorded"] is True
    entry = store.get("run-blocked").discovery_coverage[0]
    assert entry["status"] == "blocked"
    assert entry["tier"] == "harvest"


def test_record_discovery_coverage_rejects_an_unknown_tier(data_dir):
    tools_runs.start_run(run_id="run-bad-tier", trigger="scheduled")

    result = tools_runs.record_discovery_coverage(
        run_id="run-bad-tier",
        channel="dork",
        board="glassdoor",
        status="searched",
        tier="scrape",
    )

    assert result == {"recorded": False}
    assert store.get("run-bad-tier").discovery_coverage == []


def test_legacy_discovery_coverage_entry_without_tier_still_loads(data_dir):
    """A discovery_coverage entry written before "tier" existed has no such
    key; loading the record must not choke on its absence."""
    store.runs_path().parent.mkdir(parents=True, exist_ok=True)
    legacy = {
        "id": "legacy-entry-run",
        "started_at": "2024-01-01T00:00:00+00:00",
        "status": "running",
        "discovery_coverage": [
            {
                "channel": "feed",
                "board": "indeed",
                "status": "searched",
                "postings_found": 3,
                "reason": "",
            }
        ],
    }
    store.runs_path().write_text(json.dumps([legacy]), encoding="utf-8")

    record = store.get("legacy-entry-run")
    assert record is not None
    assert "tier" not in record.discovery_coverage[0]


def test_legacy_record_without_discovery_coverage_loads_with_empty_list(data_dir):
    store.runs_path().parent.mkdir(parents=True, exist_ok=True)
    legacy = {
        "id": "legacy-run",
        "started_at": "2024-01-01T00:00:00+00:00",
        "finished_at": "",
        "status": "running",
        "trigger": "scheduled",
        "apply_cap": 0,
        "postings_seen": 0,
        "screenings_recorded": 0,
        "blocked_count": 0,
        "applications_submitted": 0,
        "queued_for_approval": 0,
        "over_cap_writes": 0,
        "stopped_reason": "",
        "note": "",
    }
    store.runs_path().write_text(json.dumps([legacy]), encoding="utf-8")

    record = store.get("legacy-run")
    assert record is not None
    assert record.discovery_coverage == []


def test_finish_if_running_closes_a_record_the_agent_never_finished(data_dir):
    """The case this exists for: a run that died before the model's first turn.

    The host side created the record, the model never got far enough to call
    finish_run, and without this the record would sit at "running" forever.
    """
    store.start("crashed", trigger="manual")
    record = store.finish_if_running(
        "crashed", status="failed", stopped_reason="the LLM provider rejected every attempt"
    )
    assert record is not None
    assert record.status == "failed"
    assert record.stopped_reason == "the LLM provider rejected every attempt"
    assert record.finished_at


def test_finish_if_running_never_overwrites_the_agents_own_account(data_dir):
    """The model's finish_run names where the run actually stopped; the
    supervisor's exit-code summary is a fallback and must not replace it."""
    store.start("honest", trigger="scheduled")
    store.finish("honest", status="completed", stopped_reason="apply cap reached")

    assert store.finish_if_running("honest", status="failed", stopped_reason="exit 3") is None

    record = store.get("honest")
    assert record.status == "completed"
    assert record.stopped_reason == "apply cap reached"


def test_finish_if_running_is_a_no_op_for_an_unknown_run(data_dir):
    assert store.finish_if_running("never-started", status="failed") is None
    assert store.get("never-started") is None


def test_close_orphaned_closes_only_running_records(data_dir):
    store.start("running-1", trigger="scheduled")
    store.start("running-2", trigger="scheduled")
    store.start("completed-1", trigger="scheduled")
    store.finish("completed-1", status="completed")

    closed = store.close_orphaned()

    assert {r.id for r in closed} == {"running-1", "running-2"}
    for record in closed:
        assert record.status == "failed"
        assert record.stopped_reason == "orphaned"
        assert record.finished_at

    completed = store.get("completed-1")
    assert completed.status == "completed"


def test_close_orphaned_spares_except_run_id(data_dir):
    store.start("run-A", trigger="scheduled")
    store.start("run-B", trigger="scheduled")

    closed = store.close_orphaned(except_run_id="run-A")

    assert [r.id for r in closed] == ["run-B"]

    run_a = store.get("run-A")
    assert run_a.status == "running"

    run_b = store.get("run-B")
    assert run_b.status == "failed"
    assert run_b.stopped_reason == "orphaned"


def test_close_orphaned_returns_empty_when_nothing_running(data_dir):
    store.start("done-1", trigger="scheduled")
    store.finish("done-1", status="completed")
    store.start("done-2", trigger="scheduled")
    store.finish("done-2", status="completed")

    assert store.close_orphaned() == []

    all_runs = store.load_all()
    assert all(r.status == "completed" for r in all_runs)


def test_heartbeat_updates_running_and_ignores_terminal_or_unknown(data_dir):
    store.start("hb-1", trigger="scheduled")
    updated = store.heartbeat("hb-1")
    assert updated is not None
    assert updated.last_heartbeat_at

    store.finish("hb-1", status="completed")
    assert store.heartbeat("hb-1") is None
    assert store.heartbeat("no-such-run") is None


def test_close_orphaned_spares_fresh_heartbeat_and_uses_last_seen_finished_at(data_dir):
    """Foreign RUN_ONCE containers stay alive via fresh heartbeats during app restart,
    while stale/unheartbeated orphans stamp finished_at to last-known-alive time."""
    from datetime import datetime, timedelta, timezone

    now = datetime(2027, 1, 5, 12, 0, 0, tzinfo=timezone.utc)
    monday = (now - timedelta(days=3)).isoformat()
    fresh = (now - timedelta(seconds=20)).isoformat()

    store.start("foreign-live", trigger="startup")
    store.start("stale-monday", trigger="scheduled")
    runs = store.load_all()
    for r in runs:
        if r.id == "foreign-live":
            r.started_at = monday
            r.last_heartbeat_at = fresh
        elif r.id == "stale-monday":
            r.started_at = monday
            r.last_heartbeat_at = monday
    store._write_all(runs)

    closed = store.close_orphaned(except_run_id=None, now=now)
    assert [r.id for r in closed] == ["stale-monday"]
    assert closed[0].finished_at == monday
    assert store.get("foreign-live").status == "running"


def test_close_stale_heartbeats_sweeps_dead_runs_and_preserves_live_ones(data_dir):
    from datetime import datetime, timedelta, timezone
    import pytest

    now = datetime(2027, 1, 5, 12, 0, 0, tzinfo=timezone.utc)
    stale_ts = (now - timedelta(seconds=240)).isoformat()
    fresh_ts = (now - timedelta(seconds=25)).isoformat()

    store.start("live-hb", trigger="scheduled")
    store.start("dead-hb", trigger="scheduled")
    store.start("dead-no-hb", trigger="manual")
    runs = store.load_all()
    for r in runs:
        if r.id == "live-hb":
            r.started_at = stale_ts
            r.last_heartbeat_at = fresh_ts
        elif r.id == "dead-hb":
            r.started_at = (now - timedelta(minutes=10)).isoformat()
            r.last_heartbeat_at = stale_ts
        elif r.id == "dead-no-hb":
            r.started_at = stale_ts
            r.last_heartbeat_at = ""
    store._write_all(runs)

    closed = store.close_stale_heartbeats(stale_after_seconds=180, now=now)
    by_id = {r.id: r for r in closed}
    assert set(by_id) == {"dead-hb", "dead-no-hb"}
    assert by_id["dead-hb"].finished_at == stale_ts
    assert by_id["dead-hb"].stopped_reason == store.STALE_HEARTBEAT_REASON
    assert by_id["dead-no-hb"].finished_at == stale_ts
    assert store.get("live-hb").status == "running"

    with pytest.raises(ValueError, match="positive"):
        store.close_stale_heartbeats(stale_after_seconds=0)


def test_a_negative_offset_reads_from_the_newest_not_the_end(data_dir):
    """A negative index into a Python list reads from the END, so an unguarded
    slice would answer a paged-past-the-start client with the OLDEST runs while
    calling them the newest. The route clamps too; this pins the store's own
    guard, which nothing else was testing."""
    _dated_runs(3)
    assert [r.id for r in store.list_recent(limit=2, offset=-5)] == ["run-2", "run-1"]


def test_list_page_returns_the_page_and_the_total_it_came_from(data_dir):
    _dated_runs(12)

    page, total = store.list_page(limit=5, offset=5)

    assert [r.id for r in page] == ["run-6", "run-5", "run-4", "run-3", "run-2"]
    assert total == 12


def test_list_page_totals_everything_even_when_the_page_is_empty(data_dir):
    _dated_runs(3)

    page, total = store.list_page(limit=5, offset=99)

    assert page == []
    assert total == 3


def test_list_page_with_no_limit_returns_everything(data_dir):
    _dated_runs(7)

    page, total = store.list_page(limit=0)

    assert len(page) == 7
    assert total == 7


def test_append_note_joins_existing_note_with_newline(data_dir):
    store.start("run-note-1", trigger="scheduled", apply_cap=0)

    store.append_note("run-note-1", "first")
    second = store.append_note("run-note-1", "second")

    assert second.note == "first\nsecond"
    assert store.get("run-note-1").note == "first\nsecond"


def test_concurrent_append_notes_do_not_lose_either_update(data_dir):
    store.start("run-note-race", trigger="scheduled", apply_cap=0)

    threads = [
        threading.Thread(target=store.append_note, args=("run-note-race", "a")),
        threading.Thread(target=store.append_note, args=("run-note-race", "b")),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    note = store.get("run-note-race").note
    assert "a" in note.split("\n")
    assert "b" in note.split("\n")


def test_finish_refused_defaults_false(data_dir):
    record = store.start("run-fr-1", trigger="scheduled", apply_cap=0)
    assert record.finish_refused is False


def test_mark_finish_refused_persists(data_dir):
    store.start("run-fr-2", trigger="scheduled", apply_cap=0)

    marked = store.mark_finish_refused("run-fr-2")
    assert marked.finish_refused is True

    fetched = store.get("run-fr-2")
    assert fetched.finish_refused is True


def test_old_record_without_finish_refused_key_loads_as_false(data_dir):
    from truthcv.domain.runs.model import RunRecord

    record = RunRecord.from_dict({"id": "run-fr-3", "status": "running"})
    assert record.finish_refused is False


def test_mark_finish_refused_unknown_run_id_returns_none(data_dir):
    assert store.mark_finish_refused("no-such-run") is None


def test_finish_refusals_defaults_zero(data_dir):
    record = store.start("run-frn-1", trigger="scheduled", apply_cap=0)
    assert record.finish_refusals == 0


def test_old_record_without_finish_refusals_key_loads_as_zero(data_dir):
    from truthcv.domain.runs.model import RunRecord

    record = RunRecord.from_dict({"id": "run-frn-2", "status": "running"})
    assert record.finish_refusals == 0


def test_finish_persists_items_failed_and_errors_with_caps(data_dir):
    store.start("run-if-1", trigger="scheduled", apply_cap=0)
    errors = ["x" * (store.MAX_ITEM_ERROR_CHARS + 50)] * (store.MAX_ITEM_ERRORS + 5)
    store.finish("run-if-1", items_failed=-3, item_errors=errors)
    assert store.get("run-if-1").items_failed == 0
    got = store.get("run-if-1").item_errors
    assert len(got) == store.MAX_ITEM_ERRORS
    assert all(len(e) == store.MAX_ITEM_ERROR_CHARS for e in got)

    store.start("run-if-2", trigger="scheduled", apply_cap=0)
    store.finish("run-if-2", items_failed=2, item_errors=["a", "b"])
    rec = store.get("run-if-2")
    assert rec.items_failed == 2
    assert rec.item_errors == ["a", "b"]


def test_second_finish_without_item_fields_keeps_recorded_failures(data_dir):
    store.start("run-if-5", trigger="scheduled", apply_cap=0)
    store.finish("run-if-5", items_failed=1, item_errors=["screen failed"])
    store.finish("run-if-5", status="failed", stopped_reason="browser died")
    rec = store.get("run-if-5")
    assert rec.status == "failed"
    assert rec.items_failed == 1
    assert rec.item_errors == ["screen failed"]


def test_old_record_without_item_fields_loads_as_defaults(data_dir):
    from truthcv.domain.runs.model import RunRecord

    record = RunRecord.from_dict({"id": "run-if-3", "status": "running"})
    assert record.items_failed == 0
    assert record.item_errors == []


def test_finish_run_with_items_failed_completes(data_dir):
    tools_runs.start_run("run-if-4")
    result = tools_runs.finish_run(
        run_id="run-if-4", status="completed", items_failed=1, item_errors=["boom"]
    )
    assert result["recorded"] is True
    assert result["items_failed"] == 1
    assert result["item_errors"] == ["boom"]


def test_mark_finish_refused_increments_finish_refusals(data_dir):
    store.start("run-frn-3", trigger="scheduled", apply_cap=0)

    store.mark_finish_refused("run-frn-3")
    second = store.mark_finish_refused("run-frn-3")

    assert second.finish_refusals == 2
    assert second.finish_refused is True
