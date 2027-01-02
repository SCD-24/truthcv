"""Gmail suggestion routes: list pending and dismiss."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import truthcv.domain.applications as applications
import truthcv.infra.secretstore as secretstore
from truthcv.adapters.http.main import app
from truthcv.domain.gmailsync.model import GmailSuggestion
from truthcv.domain.gmailsync.store import save_suggestions

FERNET_KEY = "h2oN5GQVeWVhciVjWNImtAmWFyPGlrWvDCq8vXuqfmo="
URL = "/api/gmail/suggestions"


@pytest.fixture()
def client(data_dir, monkeypatch):
    """TestClient with an encryption key and no env-provided Jev key."""
    monkeypatch.setenv("ENCRYPTION_KEY", FERNET_KEY)
    monkeypatch.delenv("JEV_API_KEY", raising=False)
    return TestClient(app)


def _open_gate() -> None:
    """Open the Gmail tracking gate."""
    secretstore.set_connection("jev", {"apiKey": "jev_secret", "useForEmailTracking": True})


def _s(sid: str, state: str = "pending", date: str = "2024-01-01") -> GmailSuggestion:
    """Build a suggestion."""
    return GmailSuggestion(id=sid, state=state, date=date)


def test_gate_closed_is_403(client):
    """Both routes 403 when the gate is closed."""
    assert client.get(URL).status_code == 403
    assert client.post(URL + "/dismiss", json={"ids": ["a"]}).status_code == 403


def test_list_pending_newest_first_with_paging(client):
    """Only pending, newest first, with total and limit/offset."""
    _open_gate()
    save_suggestions([
        _s("old", date="2024-01-01"),
        _s("new", date="2024-03-01"),
        _s("mid", date="2024-02-01"),
        _s("done", "dismissed", date="2024-04-01"),
    ])
    body = client.get(URL).json()
    assert [i["id"] for i in body["items"]] == ["new", "mid", "old"]
    assert body["total"] == 3
    page = client.get(URL, params={"limit": 1, "offset": 1}).json()
    assert [i["id"] for i in page["items"]] == ["mid"]
    assert page["total"] == 3


def test_limit_over_max_is_422(client):
    """limit above the maximum is rejected."""
    _open_gate()
    assert client.get(URL, params={"limit": 101}).status_code == 422


def test_dismiss_returns_counts(client):
    """Dismiss flips pending and reports remaining pending."""
    _open_gate()
    save_suggestions([_s("a"), _s("b")])
    resp = client.post(URL + "/dismiss", json={"ids": ["a"]})
    assert resp.status_code == 200
    assert resp.json() == {"dismissed": 1, "pending": 1}


def _accept_url(sid: str) -> str:
    """URL of the accept route for one suggestion."""
    return f"{URL}/{sid}/accept"


def _rejection_for(app_id: str, sid: str = "r1", **overrides) -> GmailSuggestion:
    """A pending rejection suggestion for the given application."""
    fields = {
        "id": sid,
        "application_id": app_id,
        "sender": "Recruiter <no-reply@acme.example>",
        "subject": "Your application",
        "date": "2024-01-01",
        "classification": "rejection",
        "suggested_status": "Rejected",
        "state": "pending",
    }
    fields.update(overrides)
    return GmailSuggestion(**fields)


def test_accept_gate_closed_is_403(client):
    """Accept 403s when the gate is closed."""
    assert client.post(_accept_url("a")).status_code == 403


def test_accept_applies_status_and_reports_pending(client):
    """Accept updates the application and returns the applied suggestion plus pending count."""
    _open_gate()
    app_rec = applications.create({"company": "Acme Corp", "status": "Applied"})
    save_suggestions([_rejection_for(app_rec.id), _s("other")])
    resp = client.post(_accept_url("r1"))
    assert resp.status_code == 200
    body = resp.json()
    assert body["suggestion"]["state"] == "applied"
    assert body["pending"] == 1
    assert applications.get(app_rec.id).status == "Rejected"


def test_accept_unknown_is_404(client):
    """An unknown id is 404."""
    _open_gate()
    assert client.post(_accept_url("missing")).status_code == 404


@pytest.mark.parametrize(
    "overrides",
    [{"state": "dismissed"}, {"classification": "other", "suggested_status": ""}],
)
def test_accept_not_acceptable_is_409(client, overrides):
    """Dismissed or status-less suggestions are 409 and leave the application alone."""
    _open_gate()
    app_rec = applications.create({"company": "Acme Corp", "status": "Applied"})
    save_suggestions([_rejection_for(app_rec.id, **overrides)])
    assert client.post(_accept_url("r1")).status_code == 409
    assert applications.get(app_rec.id).status == "Applied"


def test_dismiss_empty_ids_is_422(client):
    """Empty ids list is rejected."""
    _open_gate()
    assert client.post(URL + "/dismiss", json={"ids": []}).status_code == 422


def test_filtered_views_enrichment_search_and_counts(client):
    """GET supports view=actionable|other|applied, q search, unescaped snippets, and counts."""
    _open_gate()
    open_app = applications.create({"company": "OrderYOYO", "status": "Applied"})
    closed_app = applications.create({"company": "NVIDIA", "status": "Rejected"})
    save_suggestions(
        [
            GmailSuggestion(
                id="act1",
                application_id=open_app.id,
                application_label="OrderYOYO — Data Engineer",
                sender="Assessio <noreply@assessio.online>",
                sender_email="noreply@assessio.online",
                subject="Assessment invite",
                date="Thu, 10 Dec 2026 10:00:00 +0000",
                snippet="We&#39;d like to invite you",
                classification="assessment",
                suggested_status="Waiting",
                match_confidence="medium",
                state="pending",
            ),
            GmailSuggestion(
                id="stale1",
                application_id=closed_app.id,
                application_label="NVIDIA — SWE",
                sender="NVIDIA <nvidia@myworkday.com>",
                sender_email="nvidia@myworkday.com",
                subject="Thank you from NVIDIA",
                date="Mon, 21 Dec 2026 09:00:00 +0000",
                snippet="Unfortunately",
                classification="rejection",
                suggested_status="Rejected",
                match_confidence="low",
                state="pending",
            ),
            GmailSuggestion(
                id="noise1",
                application_id=open_app.id,
                application_label="OrderYOYO — Data Engineer",
                sender="LinkedIn <jobalerts-noreply@linkedin.com>",
                sender_email="jobalerts-noreply@linkedin.com",
                subject="KAYAK is hiring",
                date="Wed, 9 Dec 2026 13:00:00 +0000",
                snippet="Job alert",
                classification="other",
                suggested_status="",
                match_confidence="high",
                match_evidence=["sender domain matched linkedin.com"],
                state="pending",
            ),
            GmailSuggestion(
                id="applied1",
                application_id=closed_app.id,
                application_label="NVIDIA — SWE",
                sender="NVIDIA <nvidia@myworkday.com>",
                sender_email="nvidia@myworkday.com",
                subject="Auto applied rejection",
                date="Tue, 22 Dec 2026 09:00:00 +0000",
                classification="rejection",
                suggested_status="Rejected",
                state="applied",
                decision="confirmed",
            ),
        ]
    )

    act = client.get(URL, params={"view": "actionable"}).json()
    assert [i["id"] for i in act["items"]] == ["stale1", "act1"]
    assert act["items"][0]["current_status"] == "Rejected"
    assert act["items"][0]["is_stale"] is True
    assert act["items"][1]["snippet"] == "We'd like to invite you"
    assert act["items"][1]["is_stale"] is False
    assert act["counts"] == {
        "pending": 3,
        "actionable": 2,
        "other": 1,
        "stale": 1,
        "noise": 1,
        "applied": 1,
    }

    searched = client.get(URL, params={"view": "actionable", "q": "assessio"}).json()
    assert [i["id"] for i in searched["items"]] == ["act1"]

    applied = client.get(URL, params={"view": "applied"}).json()
    assert [i["id"] for i in applied["items"]] == ["applied1"]


def test_accept_with_explicit_status_override_works_on_other_suggestion(client):
    """Passing an explicit status body lets the operator apply an 'other' suggestion."""
    _open_gate()
    app_rec = applications.create({"company": "OrderYOYO", "status": "Applied"})
    save_suggestions(
        [
            _rejection_for(
                app_rec.id,
                sid="o1",
                classification="other",
                suggested_status="",
                subject="Assessment invite",
            )
        ]
    )
    resp = client.post(_accept_url("o1"), json={"status": "Waiting"})
    assert resp.status_code == 200
    assert resp.json()["suggestion"]["state"] == "applied"
    assert resp.json()["suggestion"]["suggested_status"] == "Waiting"
    assert applications.get(app_rec.id).status == "Waiting"


def test_cleanup_route_dismisses_by_mode_and_respects_gate(client):
    """Cleanup route requires gate and bulk-dismisses stale/noise/other cleanly."""
    assert client.post(URL + "/cleanup", json={"mode": "noise"}).status_code == 403
    _open_gate()
    open_app = applications.create({"company": "Acme", "status": "Applied"})
    closed_app = applications.create({"company": "DoneCo", "status": "Rejected"})
    save_suggestions(
        [
            GmailSuggestion(
                id="n1",
                application_id=open_app.id,
                sender_email="jobalerts-noreply@linkedin.com",
                subject="Job alert",
                classification="other",
                suggested_status="",
                state="pending",
            ),
            GmailSuggestion(
                id="s1",
                application_id=closed_app.id,
                sender_email="hr@doneco.example",
                subject="Update",
                classification="rejection",
                suggested_status="Rejected",
                state="pending",
            ),
            GmailSuggestion(
                id="o1",
                application_id=open_app.id,
                sender_email="hr@acme.example",
                subject="Receipt",
                classification="other",
                suggested_status="",
                state="pending",
            ),
        ]
    )

    r_noise = client.post(URL + "/cleanup", json={"mode": "noise"})
    assert r_noise.status_code == 200
    assert r_noise.json()["dismissed"] == 1
    assert r_noise.json()["pending"] == 2

    r_stale = client.post(URL + "/cleanup", json={"mode": "stale"})
    assert r_stale.status_code == 200
    assert r_stale.json()["dismissed"] == 1
    assert r_stale.json()["pending"] == 1

    r_other = client.post(URL + "/cleanup", json={"mode": "other"})
    assert r_other.status_code == 200
    assert r_other.json()["dismissed"] == 1
    assert r_other.json()["pending"] == 0

