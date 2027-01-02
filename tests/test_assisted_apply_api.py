"""Tests for Assisted Apply orchestration, rollback, resume route, and screening_id filter."""

from __future__ import annotations

from fastapi.testclient import TestClient

from truthcv.adapters.http.main import app
from truthcv.adapters.mcp.tools_ledger import get_approved_applications
from truthcv.domain.screening import store
from truthcv.services import browser as browser_service
from truthcv.services import supervisor as supervisor_service
from truthcv.services.errors import UpstreamRefused


def test_start_assisted_apply_clears_blocker_and_launches_run(data_dir, monkeypatch):
    s = store.create(
        {"company": "Kpler", "role": "Senior Data Engineer", "url": "https://jobs.lever.co/kpler/1", "verdict": "passed"}
    )
    store.set_approval(s.id, "approved")
    store.record_apply_failure(s.id, "hCaptcha", blocker="captcha_required", signin_url="https://jobs.lever.co/kpler/1")

    browser_calls = []
    supervisor_calls = []

    def fake_browser(path, method="GET", body=None):
        browser_calls.append((method, path, body))
        return {
            "open": True,
            "url": body["url"],
            "startedAt": "2027-01-02T12:00:00Z",
            "evictDeadline": None,
            "mode": "assisted",
            "screeningId": body["screeningId"],
            "phase": "filling",
            "reason": "",
            "prompt": "",
        }

    def fake_supervisor(path, method="GET", body=None):
        supervisor_calls.append((method, path, body))
        return {"started": True, "running": True, "screeningId": body["screeningId"]}

    monkeypatch.setattr(browser_service, "forward_to_session_server", fake_browser)
    monkeypatch.setattr(supervisor_service, "forward_to_supervisor", fake_supervisor)

    client = TestClient(app)
    resp = client.post(f"/api/screenings/{s.id}/assisted-apply")
    assert resp.status_code == 200
    body = resp.json()
    assert body["started"] is True
    assert body["screeningId"] == s.id
    assert body["session"]["mode"] == "assisted"
    assert body["session"]["phase"] == "filling"

    assert browser_calls == [("POST", "/session/assisted", {"url": "https://jobs.lever.co/kpler/1", "screeningId": s.id})]
    assert supervisor_calls == [("POST", "/assisted-apply", {"screeningId": s.id})]
    # Prior captcha_required blocker cleared so the targeted run can claim it.
    assert store.get(s.id).apply_blocker == ""


def test_start_assisted_apply_rolls_back_session_when_supervisor_refuses(data_dir, monkeypatch):
    s = store.create(
        {"company": "ClickHouse", "role": "AI Engineer", "url": "https://jobs.ashbyhq.com/clickhouse/1", "verdict": "passed"}
    )
    store.set_approval(s.id, "approved")

    browser_calls = []

    def fake_browser(path, method="GET", body=None):
        browser_calls.append((method, path))
        return {"open": path != "/session/close", "url": s.url, "mode": "assisted"}

    def busy_supervisor(path, method="GET", body=None):
        raise UpstreamRefused(409, {"reason": "agent_running"})

    monkeypatch.setattr(browser_service, "forward_to_session_server", fake_browser)
    monkeypatch.setattr(supervisor_service, "forward_to_supervisor", busy_supervisor)

    client = TestClient(app)
    resp = client.post(f"/api/screenings/{s.id}/assisted-apply")
    assert resp.status_code == 409
    assert browser_calls == [("POST", "/session/assisted"), ("POST", "/session/close")]


def test_start_assisted_apply_rejects_missing_unapproved_or_url_less_screenings(data_dir):
    client = TestClient(app)
    assert client.post("/api/screenings/unknown-id/assisted-apply").status_code == 404

    pending = store.create({"company": "Acme", "role": "Dev", "url": "https://acme.test/1", "verdict": "deferred"})
    assert client.post(f"/api/screenings/{pending.id}/assisted-apply").status_code == 409

    no_url = store.create({"company": "Beta", "role": "Dev", "url": "", "verdict": "deferred"})
    store.set_approval(no_url.id, "approved")
    assert client.post(f"/api/screenings/{no_url.id}/assisted-apply").status_code == 400


def test_resume_assisted_session_route_forwards_action(data_dir, monkeypatch):
    seen = []
    supervisor_calls = []

    def fake_browser(path, method="GET", body=None):
        seen.append((method, path, body))
        return {
            "open": body["action"] != "cancel",
            "url": "https://jobs.lever.co/kpler/1",
            "startedAt": "2027-01-02T12:00:00Z",
            "evictDeadline": None,
            "mode": "assisted",
            "screeningId": "scr-1",
            "phase": "resuming" if body["action"] == "continue" else "cancelled",
        }

    def fake_supervisor(path, method="GET", body=None):
        supervisor_calls.append((method, path))
        return {"cancelled": True, "running": True}

    monkeypatch.setattr(browser_service, "forward_to_session_server", fake_browser)
    monkeypatch.setattr(supervisor_service, "forward_to_supervisor", fake_supervisor)
    client = TestClient(app)

    r_cont = client.post("/api/browser/session/assisted/resume", json={"action": "continue"})
    assert r_cont.status_code == 200
    assert r_cont.json()["phase"] == "resuming"
    assert supervisor_calls == []

    r_cancel = client.post("/api/browser/session/assisted/resume", json={"action": "cancel"})
    assert r_cancel.status_code == 200
    assert r_cancel.json()["open"] is False
    assert seen == [
        ("POST", "/session/assisted/resume", {"action": "continue"}),
        ("POST", "/session/assisted/resume", {"action": "cancel"}),
    ]
    assert supervisor_calls == [("POST", "/assisted-apply/cancel")]


def test_finish_run_allows_assisted_trigger_without_discovery_coverage(data_dir):
    import pytest

    from truthcv.adapters.mcp.tools_runs import finish_run, start_run
    from truthcv.domain.agentconfig import store as agentconfig_store

    cfg = agentconfig_store.load()
    cfg.profiles = [
        agentconfig_store.JobProfile(
            name="Backend",
            enabled=True,
            title_keywords=["Senior Backend Engineer"],
            keywords=["Python"],
        )
    ]
    agentconfig_store.save(cfg)

    # Confirm the same config triggers the coverage shortfall guard for normal runs.
    start_run(run_id="scheduled-shortfall-test", trigger="scheduled")
    with pytest.raises(ValueError, match="dork: worked 0/"):
        finish_run(run_id="scheduled-shortfall-test", status="completed")

    # Assisted apply runs skip discovery by design and must complete cleanly.
    started = start_run(run_id="assisted-finish-test", trigger="assisted")
    assert started["recorded"] is True

    finished = finish_run(run_id="assisted-finish-test", status="completed")
    assert finished["recorded"] is True
    assert finished["status"] == "completed"


def test_get_approved_applications_screening_id_targets_exact_item(data_dir):
    first = store.create({"company": "First", "role": "Eng", "url": "https://first.test/1", "verdict": "passed"})
    second = store.create({"company": "Second", "role": "Eng", "url": "https://second.test/2", "verdict": "passed"})
    store.set_approval(first.id, "approved")
    store.set_approval(second.id, "approved")

    targeted = get_approved_applications(run_id="assisted-run", limit=1, screening_id=second.id)
    assert [item["screening_id"] for item in targeted] == [second.id]
    assert targeted[0]["claimed_by_run"] == "assisted-run"
    assert store.get(first.id).claimed_by_run == ""
