"""report_apply_failure carries the structured login-wall blocker through to the store."""

from __future__ import annotations

from truthcv.adapters.mcp.tools_ledger import report_apply_failure
from truthcv.adapters.mcp.mcp_app import _TOOL_REGISTRY
from truthcv.domain.screening import store


def test_reports_a_login_wall_with_its_url(data_dir):
    s = store.create({"company": "Acme", "role": "Dev", "verdict": "passed"})
    result = report_apply_failure(
        s.id,
        "sign-in required",
        blocker="login_required",
        signin_url="https://acme.wd3.myworkdayjobs.com/login",
    )
    assert result == {"ok": True, "attempts": 1}
    stored = store.get(s.id)
    assert stored.apply_blocker == "login_required"
    assert stored.signin_url == "https://acme.wd3.myworkdayjobs.com/login"


def test_plain_failure_still_works(data_dir):
    s = store.create({"company": "Acme", "role": "Dev", "verdict": "passed"})
    result = report_apply_failure(s.id, "form timed out")
    assert result["ok"] is True
    assert store.get(s.id).apply_blocker == ""


def test_unknown_id_is_still_reported_cleanly(data_dir):
    result = report_apply_failure("nope", "x", blocker="login_required")
    assert result == {"ok": False, "reason": "unknown screening id"}


def test_tool_description_tells_the_agent_about_login_walls():
    _fn, description = _TOOL_REGISTRY["report_apply_failure"]
    assert "login_required" in description
    assert "captcha_required" in description
    assert "needs_input" in description


def test_reports_captcha_and_needs_input_blockers_and_holds_queue(data_dir):
    import pytest
    from fastapi.testclient import TestClient
    from truthcv.adapters.http.main import app
    from truthcv.adapters.mcp.tools_ledger import get_approved_applications
    from truthcv.services.screenings import clear_login_blockers_for_host, signin_queue

    s_captcha = store.create(
        {"company": "Kpler", "role": "Senior Data Engineer", "url": "https://jobs.lever.co/kpler/1", "verdict": "passed"}
    )
    store.set_approval(s_captcha.id, "approved")
    s_input = store.create(
        {"company": "Kausable", "role": "AI Engineer", "url": "https://join.com/companies/kausable/1", "verdict": "passed"}
    )
    store.set_approval(s_input.id, "approved")

    res_c = report_apply_failure(
        s_captcha.id, "hCaptcha before submit", blocker="CAPTCHA_REQUIRED", signin_url="https://jobs.lever.co/kpler/1"
    )
    res_i = report_apply_failure(
        s_input.id, "Favorite coffee canary prompt", blocker="needs_input", signin_url="https://join.com/companies/kausable/1"
    )
    assert res_c == {"ok": True, "attempts": 1}
    assert res_i == {"ok": True, "attempts": 1}

    by_id = {item["screening_id"]: item for item in get_approved_applications(run_id="run-1")}
    assert by_id[s_captcha.id]["blocked_reason"] == "captcha_required"
    assert by_id[s_captcha.id]["claimed_by_run"] == ""
    assert by_id[s_input.id]["blocked_reason"] == "needs_input"
    assert by_id[s_input.id]["claimed_by_run"] == ""

    # Sign-in queue and login clearing remain strictly scoped to login_required.
    assert signin_queue() == []
    assert clear_login_blockers_for_host("jobs.lever.co") == 0
    assert store.get(s_captcha.id).apply_blocker == "captcha_required"

    # Unknown blocker fails loudly at the MCP boundary.
    with pytest.raises(ValueError, match="Unknown apply blocker"):
        report_apply_failure(s_captcha.id, "bad", blocker="made_up_blocker")

    # HTTP GET /api/screenings exposes applyBlocker in camelCase.
    client = TestClient(app)
    resp = client.get("/api/screenings?approval=approved")
    assert resp.status_code == 200
    wire_by_id = {row["id"]: row for row in resp.json()}
    assert wire_by_id[s_captcha.id]["applyBlocker"] == "captcha_required"
    assert wire_by_id[s_input.id]["applyBlocker"] == "needs_input"

    # Operator recovery: DELETE /api/screenings/{id}/apply-failure clears blocker and unblocks queue.
    cleared = client.delete(f"/api/screenings/{s_captcha.id}/apply-failure")
    assert cleared.status_code == 200
    assert cleared.json()["applyBlocker"] == ""
    assert cleared.json()["applyError"] == ""
    assert cleared.json()["applyAttempts"] == 1
    requeued = {item["screening_id"]: item for item in get_approved_applications()}
    assert requeued[s_captcha.id]["blocked_reason"] == ""
    assert client.delete("/api/screenings/missing-id/apply-failure").status_code == 404
