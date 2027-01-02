"""Tests for server-side pipeline analytics aggregation and HTTP route."""

from __future__ import annotations

from datetime import date

from fastapi.testclient import TestClient

import truthcv.domain.applications.store as app_store
import truthcv.domain.screening.store as screening_store
import truthcv.services.analytics as analytics_service
from truthcv.adapters.http.main import app


def test_normalize_source_collapses_urls_and_prefixes():
    assert analytics_service.normalize_source("") == "unspecified"
    assert analytics_service.normalize_source("direct") == "direct"
    assert analytics_service.normalize_source("dork/jobs.lever.co") == "dork"
    assert analytics_service.normalize_source("remoterocketship/api") == "remoterocketship"
    assert (
        analytics_service.normalize_source("https://job-boards.greenhouse.io/acme/jobs/123")
        == "greenhouse.io"
    )
    assert (
        analytics_service.normalize_source(
            "wearedevelopers.com (direct-search board); apply via adzuna.de"
        )
        == "wearedevelopers.com"
    )


def test_compute_pipeline_analytics_aggregates_funnel_reasons_sources_and_profiles(data_dir):
    # Create real records through the domain stores so IDs and defaults match production.
    s_passed = screening_store.create(
        {
            "company": "Acme AI",
            "role": "Agentic Engineer",
            "url": "https://jobs.ashbyhq.com/acme/1",
            "screened_date": "2026-12-28",
            "verdict": "passed",
            "source": "direct",
            "profile": "Agentic Engineer",
        }
    )
    screening_store.mark_applied(s_passed.id)

    s_deferred_old = screening_store.create(
        {
            "company": "Old Corp",
            "role": "Data Engineer",
            "url": "https://jobs.ashbyhq.com/old/2",
            "screened_date": "2026-09-01",
            "verdict": "deferred",
            "source": "feed",
            "profile": "Data Engineer",
        }
    )
    screening_store.mark_applied(s_deferred_old.id)

    s_rejected_remote = screening_store.create(
        {
            "company": "Onsite GmbH",
            "role": "Backend",
            "url": "https://example.com/jobs/3",
            "screened_date": "2026-12-29",
            "verdict": "rejected",
            "failing_criterion": "Remote model: on-site",
            "source": "direct",
            "profile": "Agentic Engineer",
        }
    )
    assert s_rejected_remote.verdict == "rejected"

    s_rejected_lang = screening_store.create(
        {
            "company": "Deutsch AG",
            "role": "ML Engineer",
            "url": "https://example.com/jobs/4",
            "screened_date": "2026-12-30",
            "verdict": "rejected",
            "failing_criterion": "working_language",
            "source": "dork/jobs.lever.co",
            "profile": "Data Engineer",
        }
    )
    assert s_rejected_lang.verdict == "rejected"

    s_unreadable = screening_store.create(
        {
            "company": "Blocked Co",
            "role": "SWE",
            "url": "https://example.com/jobs/5",
            "screened_date": "2026-12-30",
            "verdict": "",
            "screening_blocker": "unreadable",
            "source": "feed",
        }
    )
    assert s_unreadable.screening_blocker == "unreadable"

    s_stuck = screening_store.create(
        {
            "company": "Stuck Corp",
            "role": "AI Engineer",
            "url": "https://example.com/jobs/6",
            "screened_date": "2026-12-31",
            "verdict": "passed",
            "source": "direct",
            "profile": "Agentic Engineer",
        }
    )
    screening_store.set_approval(s_stuck.id, "approved")
    screening_store.record_apply_failure(
        s_stuck.id, "Sign-in required", blocker="login_required", signin_url="https://example.com/login"
    )

    # Resolved apply blocker on an already-applied screening must NOT appear as active.
    s_resolved = screening_store.create(
        {
            "company": "Resolved Co",
            "role": "AI Engineer",
            "url": "https://example.com/jobs/7",
            "screened_date": "2026-12-20",
            "verdict": "passed",
            "source": "direct",
        }
    )
    screening_store.set_approval(s_resolved.id, "approved")
    screening_store.record_apply_failure(s_resolved.id, "Needs login", blocker="login_required")
    screening_store.mark_applied(s_resolved.id)

    # Pending approval older than 30d still appears in live queue count even when days=30.
    s_old_pending = screening_store.create(
        {
            "company": "Old Pending Co",
            "role": "AI Engineer",
            "url": "https://example.com/jobs/8",
            "screened_date": "2026-08-15",
            "verdict": "passed",
            "source": "direct",
        }
    )
    screening_store.set_approval(s_old_pending.id, "pending")

    # Link applications to both the recent and older screening.
    app_store.create(
        {
            "company": "Acme AI",
            "role": "Agentic Engineer",
            "submitted": True,
            "application_date": "2026-12-28",
            "status": "Applied",
            "screening_id": s_passed.id,
        }
    )
    app_store.create(
        {
            "company": "Old Corp",
            "role": "Data Engineer",
            "submitted": True,
            "application_date": "2026-09-01",
            "status": "Rejected",
            "screening_id": s_deferred_old.id,
        }
    )

    # All-time snapshot
    all_time = analytics_service.compute_pipeline_analytics(today=date(2027, 1, 2))
    assert all_time.funnel.total == 8
    assert all_time.funnel.evaluated == 7
    assert all_time.funnel.unreadable == 1
    assert all_time.funnel.passed == 4
    assert all_time.funnel.deferred == 1
    assert all_time.funnel.rejected == 2
    assert all_time.funnel.pending_approval == 1
    assert all_time.funnel.approved_queued == 1
    assert all_time.funnel.applied == 3
    assert {r.key: r.count for r in all_time.rejection_reasons} == {
        "remote_model": 1,
        "working_language": 1,
    }
    assert {b.key: b.count for b in all_time.screening_blockers} == {"unreadable": 1}
    assert {b.key: b.count for b in all_time.active_apply_blockers} == {"login_required": 1}
    assert all_time.screening_profiles == {
        s_passed.id: "Agentic Engineer",
        s_deferred_old.id: "Data Engineer",
    }

    # 30-day window excludes older screenings from funnel, but preserves
    # live pending_approval queue counts and screening_profiles!
    recent = analytics_service.compute_pipeline_analytics(days=30, today=date(2027, 1, 2))
    assert recent.funnel.total == 6
    assert recent.funnel.deferred == 0
    assert recent.funnel.applied == 2
    assert recent.funnel.pending_approval == 1
    assert recent.funnel.approved_queued == 1
    assert recent.screening_profiles == {
        s_passed.id: "Agentic Engineer",
        s_deferred_old.id: "Data Engineer",
    }


def test_pipeline_analytics_http_route_and_validation(data_dir):
    client = TestClient(app)

    r = client.get("/api/analytics/pipeline")
    assert r.status_code == 200
    body = r.json()
    assert body["days"] is None
    assert body["funnel"]["total"] == 0
    assert body["rejectionReasons"] == []
    assert body["sources"] == []
    assert body["screeningBlockers"] == []
    assert body["activeApplyBlockers"] == []
    assert body["screeningProfiles"] == {}

    r30 = client.get("/api/analytics/pipeline?days=30")
    assert r30.status_code == 200
    assert r30.json()["days"] == 30

    r_bad = client.get("/api/analytics/pipeline?days=0")
    assert r_bad.status_code == 422


def test_source_overflow_merges_into_single_other_row(data_dir):
    # Create 12 distinct sources plus an explicit "other" source.
    for i in range(12):
        screening_store.create(
            {
                "company": f"Co {i}",
                "role": "SWE",
                "url": f"https://board{i}.example/job/{i}",
                "screened_date": "2026-12-30",
                "verdict": "rejected",
                "failing_criterion": "role_fit",
                "source": f"board{i}.example",
            }
        )
    screening_store.create(
        {
            "company": "Explicit Other",
            "role": "SWE",
            "url": "https://other.example/job/1",
            "screened_date": "2026-12-30",
            "verdict": "rejected",
            "failing_criterion": "role_fit",
            "source": "other",
        }
    )

    summary = analytics_service.compute_pipeline_analytics(today=date(2027, 1, 2))
    other_rows = [s for s in summary.sources if s.source == "other"]
    assert len(other_rows) == 1
    assert other_rows[0].total == 3  # 2 overflow boards + 1 explicit "other"
    assert len(summary.sources) == 11  # 10 top + 1 merged "other"

