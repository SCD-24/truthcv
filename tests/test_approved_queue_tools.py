"""The agent's read-only view of the approved queue, and its failure reporting.

Two hazards are guarded server-side rather than by prompt: an item already
applied to must not be handed back (the retry policy would double-submit), and
a company in cooldown must come back flagged rather than vanish, so the agent
reports why it did not go out.
"""

from __future__ import annotations

import pytest

import truthcv.domain.applications.store as apps
import truthcv.domain.screening.store as store
from truthcv.adapters.mcp import tools_ledger
from truthcv.adapters.mcp.tools_ledger import get_approved_applications, report_apply_failure
from truthcv.domain.companyresearch import store as findings_store


def _approved(company="Contoso Labs", url="https://contoso.example/jobs/1"):
    s = store.create(
        {"company": company, "role": "Staff", "url": url, "verdict": "deferred"}
    )
    store.set_approval(s.id, "approved")
    return s


def test_returns_approved_items(data_dir):
    s = _approved()
    items = get_approved_applications()
    assert [(i["screening_id"], i["company"], i["url"]) for i in items] == [
        (s.id, "Contoso Labs", "https://contoso.example/jobs/1")
    ]


def test_excludes_pending_and_rejected(data_dir):
    store.create({"company": "A", "verdict": "deferred"})
    r = store.create({"company": "B", "verdict": "deferred"})
    store.set_approval(r.id, "rejected")
    assert get_approved_applications() == []


def test_already_applied_url_is_flagged_not_hidden(data_dir):
    """Retry-forever would otherwise re-submit an application whose confirmation
    capture failed. It comes back flagged, so a queued item that stops moving
    says why instead of vanishing from every run at zero attempts."""
    _approved(url="https://contoso.example/jobs/1")
    apps.create(
        {
            "company": "Contoso Labs",
            "application_url": "https://contoso.example/jobs/1",
            "submitted": True,
        }
    )
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["already_applied"]


def test_open_contradiction_blocks_but_does_not_hide_the_item(data_dir):
    """A company whose own research disagrees with itself must not be applied
    to, but the agent still needs to see the item to report why it did not go
    out — the same discipline cooldown uses."""
    _approved(company="Contoso Labs")
    findings_store.record(
        "Contoso Labs", "employer_rating", "4.5", "https://a.example/x", "press", "", "agent"
    )
    findings_store.record(
        "Contoso Labs", "employer_rating", "3.0", "https://b.example/y", "review_site", "", "agent"
    )

    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["contradictory_research"]
    assert items[0]["contradictions"]
    assert items[0]["contradictions"][0]["claim"] == "employer_rating"


def test_resolving_the_contradiction_clears_the_block(data_dir):
    first = findings_store.record(
        "Contoso Labs", "employer_rating", "4.5", "https://a.example/x", "press", "", "agent"
    )
    findings_store.record(
        "Contoso Labs", "employer_rating", "3.0", "https://b.example/y", "review_site", "", "agent"
    )
    _approved(company="Contoso Labs")
    findings_store.resolve(first.id, "rejected")

    items = get_approved_applications()
    assert items[0]["blocked_reason"] != "contradictory_research"
    assert items[0]["contradictions"] == []


def test_already_applied_outranks_contradictory_research(data_dir):
    _approved(company="Contoso Labs", url="https://contoso.example/jobs/1")
    apps.create(
        {
            "company": "Contoso Labs",
            "application_url": "https://contoso.example/jobs/1",
            "submitted": True,
        }
    )
    findings_store.record(
        "Contoso Labs", "employer_rating", "4.5", "https://a.example/x", "press", "", "agent"
    )
    findings_store.record(
        "Contoso Labs", "employer_rating", "3.0", "https://b.example/y", "review_site", "", "agent"
    )

    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["already_applied"]


def test_unsubmitted_ledger_row_does_not_block(data_dir):
    """The ledger also holds reconstructed placeholders for postings nobody
    applied to. Matching one hid a legitimately approved item from every run."""
    import truthcv.engines.coverletter.store as letters

    s = _approved(url="https://contoso.example/jobs/1")
    letters.save(s.id, letters.CoverLetterDraft(text="Dear team,"))
    apps.create(
        {
            "company": "Contoso Labs",
            "application_url": "https://contoso.example/jobs/1",
            "submitted": False,
            "status": "pending",
        }
    )
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == [""]


def test_confirmation_text_counts_as_a_submission(data_dir):
    """Rows predating `record_application` naming `submitted` can carry False
    despite having gone out; a captured confirmation is the corroboration."""
    import truthcv.domain.applications.store as apps_store
    from truthcv.domain.applications.model import Confirmation

    _approved(url="https://contoso.example/jobs/1")
    a = apps.create(
        {
            "company": "Contoso Labs",
            "application_url": "https://contoso.example/jobs/1",
            "submitted": False,
        }
    )
    apps_store.save_confirmation(a.id, Confirmation(text="Application submitted!"))
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["already_applied"]


def test_already_applied_outranks_cooldown(data_dir):
    """Both hazards can name the same item; already_applied is the one that
    says it must not go out at all rather than not yet."""
    import truthcv.domain.agentconfig.store as agent_config_store

    s = _approved(url="https://contoso.example/jobs/1")
    apps.create(
        {
            "company": "Contoso Labs",
            "application_url": "https://contoso.example/jobs/1",
            "submitted": True,
        }
    )
    cfg = agent_config_store.load()
    cfg.blocked_companies = [s.company]
    agent_config_store.save(cfg)

    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["already_applied"]


def test_record_application_marks_the_row_submitted(data_dir):
    """The guard above keys on `submitted`; a row the agent records with it
    still False would hand the same posting back on the next run."""
    from truthcv.adapters.mcp.tools_ledger import record_application

    created = record_application(
        company="Contoso Labs", application_url="https://contoso.example/jobs/1"
    )
    assert created["submitted"] is True


def test_record_application_can_record_an_unsubmitted_row(data_dir):
    from truthcv.adapters.mcp.tools_ledger import record_application

    created = record_application(company="Contoso Labs", submitted=False)
    assert created["submitted"] is False


def test_report_apply_failure_counts_and_keeps_approval(data_dir):
    s = _approved()
    report_apply_failure(s.id, "browser died")
    reloaded = store.get(s.id)
    assert reloaded.apply_attempts == 1
    assert reloaded.apply_error == "browser died"
    assert reloaded.approval == "approved"


def test_report_apply_failure_unknown_id(data_dir):
    assert report_apply_failure("nope", "x")["ok"] is False


def test_no_url_flagged_blocked_reason(data_dir):
    """Imported records with no URL give the agent nothing to open; they must
    come back flagged instead of silently handed to the agent to flail on."""
    _approved(url="")
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["no_url"]


def test_url_present_no_cooldown_blocked_reason_empty(data_dir):
    import truthcv.engines.coverletter.store as letters

    s = _approved(url="https://contoso.example/jobs/1")
    letters.save(s.id, letters.CoverLetterDraft(text="Dear team,"))
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == [""]


def test_approved_item_carries_the_stored_letter(data_dir):
    """The agent applies with the operator's text verbatim; regenerating would
    discard the edit, which is the whole point of semi-auto."""
    import truthcv.engines.coverletter.store as letters

    s = _approved()
    letters.save(s.id, letters.CoverLetterDraft(text="My own words.", source="operator"))
    item = get_approved_applications()[0]
    assert item["cover_letter"] == "My own words."
    assert item["letter_source"] == "operator"


def test_approved_item_without_a_letter_reports_empty(data_dir):
    s = _approved()
    item = get_approved_applications()[0]
    assert item["cover_letter"] == ""
    assert item["letter_source"] == ""


def test_approved_item_with_letter_deleted_after_approval_goes_out_letterless(data_dir):
    """The approval gate no longer checks the draft at approval time; a draft
    deleted after approval must still let the agent go out with an empty
    cover letter rather than blocking the item."""
    import truthcv.engines.coverletter.store as letters

    s = _approved()
    letters.save(s.id, letters.CoverLetterDraft(text="Dear team,"))
    letters.delete(s.id)
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == [""]
    assert [i["cover_letter"] for i in items] == [""]


def test_approved_item_with_blank_letter_goes_out_letterless(data_dir):
    """A store-level blank draft (the route rejects this on save, but the guard
    here must hold regardless of how the draft went blank) goes out with an
    empty cover letter rather than being blocked."""
    import truthcv.engines.coverletter.store as letters

    s = _approved()
    letters.save(s.id, letters.CoverLetterDraft(text="   "))
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == [""]
    # cover_letter is the raw stored text; whitespace-only is still whitespace,
    # and the renderer short-circuits on it.
    assert [i["cover_letter"].strip() for i in items] == [""]


def test_approved_item_with_a_real_letter_is_unblocked(data_dir):
    import truthcv.engines.coverletter.store as letters

    s = _approved()
    letters.save(s.id, letters.CoverLetterDraft(text="Dear team,"))
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == [""]


def test_cooldown_takes_precedence_over_a_missing_letter(data_dir):
    """Both hazards apply to the same item; the report must name one reason,
    and cooldown is the more urgent of the two."""
    import truthcv.domain.agentconfig.store as agent_config_store
    import truthcv.engines.coverletter.store as letters

    s = _approved()
    letters.delete(s.id)
    cfg = agent_config_store.load()
    cfg.blocked_companies = [s.company]
    agent_config_store.save(cfg)

    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["cooldown"]


def test_active_time_window_cooldown_blocks_approved_item(data_dir):
    """A company in an active time-window cooldown (not permanently blocked)
    must still be flagged as blocked_reason='cooldown'."""
    from datetime import date

    import truthcv.domain.applications.store as app_store

    app_store.create(
        {
            "company": "Acme Corp",
            "role": "Other Engineer",
            "application_url": "https://acme.example/jobs/other",
            "submitted": True,
            "application_date": date.today().isoformat(),
        }
    )
    _approved(company="Acme Corp", url="https://acme.example/jobs/staff")

    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["cooldown"]


def test_directly_reapproving_rejected_screening_clears_its_own_cooldown(data_dir):
    """Moving a rejected screening directly to 'approved' clears its stale
    cooldown_expires so it does not self-block in the approved queue."""
    s = _approved(company="Beta GmbH", url="https://beta.example/jobs/1")
    store.set_approval(s.id, "rejected")
    assert store.get(s.id).cooldown_expires
    store.set_approval(s.id, "approved")
    assert store.get(s.id).cooldown_expires == ""
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == [""]


def test_record_application_is_idempotent_per_screening_id_reproducing_initech(data_dir):
    """The Initech incident: four record_application calls against one approved
    queue item must write ONE application row, not four. The idempotency keys on
    screening_id; a re-record improves the same row, a malformed evidence
    payload persists nothing, and the item ends up retired and double-submit
    guarded."""
    s = _approved(company="Initech", url="https://initech.example/jobs/4d090169/")

    # 1st: minimal args create the row.
    created = tools_ledger.record_application(
        screening_id=s.id,
        application_url="https://initech.example/jobs/4d090169/application",
    )
    assert created["created"] is True
    first_id = created["id"]

    # 2nd: fields_submitted arrives as a JSON-encoded STRING (the actual bug).
    created = tools_ledger.record_application(
        screening_id=s.id,
        fields_submitted='[{"label": "resume", "value": "attached", "source": "operator"}]',
    )
    assert created["created"] is False
    assert created["id"] == first_id

    # 3rd: confirmation arrives as a JSON-encoded string.
    created = tools_ledger.record_application(
        screening_id=s.id,
        confirmation='{"text": "Application submitted!", "confirmed_at": "2026-02-01"}',
    )
    assert created["created"] is False
    assert created["id"] == first_id

    # 4th: genuinely malformed evidence must raise and persist nothing.
    with pytest.raises(ValueError):
        tools_ledger.record_application(
            screening_id=s.id,
            attachments="not valid json{{{",
        )

    # Exactly one row exists, carrying the evidence calls 2 and 3 persisted.
    initech_rows = [a for a in apps.load_all() if a.company == "Initech"]
    assert len(initech_rows) == 1
    row = initech_rows[0]
    assert row.id == first_id
    assert [(f.label, f.value) for f in row.fields_submitted] == [("resume", "attached")]
    assert row.confirmation.text == "Application submitted!"

    # The approved item is retired once its application is confirmed.
    assert store.get(s.id).approval == "applied"

    # Re-approving surfaces it in the queue again, and the double-submit guard
    # now flags it: the submission row keys on the same screening_id.
    store.set_approval(s.id, "approved")
    items = get_approved_applications()
    assert [i["blocked_reason"] for i in items] == ["already_applied"]


def test_record_application_malformed_evidence_persists_nothing(data_dir):
    """Parse-before-write: a malformed evidence payload raises before any store
    write, so no orphan application row is left behind."""
    s = _approved(company="Initech", url="https://initech.example/jobs/orphan/")

    with pytest.raises(ValueError):
        tools_ledger.record_application(screening_id=s.id, confirmation="{not json")

    assert apps.load_all() == []


def _with_letter(company: str, url: str):
    import truthcv.engines.coverletter.store as letters

    s = _approved(company=company, url=url)
    letters.save(s.id, letters.CoverLetterDraft(text="Dear hiring manager,", source="generated"))
    return s


def test_two_run_ids_get_disjoint_lists(data_dir):
    """Each unblocked item is claimed for the run that receives it, so a
    second run calling immediately after must not see the same item."""
    _with_letter(company="A", url="https://a.example/1")
    _with_letter(company="B", url="https://b.example/1")

    first = get_approved_applications(run_id="run-1", limit=1)
    second = get_approved_applications(run_id="run-2")

    first_ids = {i["screening_id"] for i in first}
    second_ids = {i["screening_id"] for i in second}
    assert first_ids
    assert second_ids
    assert first_ids.isdisjoint(second_ids)
    assert all(i["claimed_by_run"] == "run-1" for i in first)
    assert all(i["claimed_by_run"] == "run-2" for i in second)


def test_cap_honoured_from_explicit_limit(data_dir):
    for i in range(3):
        _with_letter(company=f"C{i}", url=f"https://c{i}.example/1")
    items = get_approved_applications(run_id="run-cap", limit=2)
    assert len(items) == 2


def test_cap_honoured_from_agent_config(data_dir):
    import truthcv.domain.agentconfig.store as agent_config_store

    cfg = agent_config_store.load()
    cfg.max_applications_per_run = 1
    agent_config_store.save(cfg)

    for i in range(3):
        _with_letter(company=f"D{i}", url=f"https://d{i}.example/1")
    items = get_approved_applications(run_id="run-cfg-cap")
    assert len(items) == 1


def test_blocked_item_consumes_no_cap_budget(data_dir):
    _with_letter(company="Contoso Labs", url="https://contoso.example/jobs/1")
    apps.create(
        {
            "company": "Contoso Labs",
            "application_url": "https://contoso.example/jobs/1",
            "submitted": True,
        }
    )
    _with_letter(company="Fresh Co", url="https://fresh.example/jobs/1")

    items = get_approved_applications(run_id="run-blocked", limit=1)
    reasons = {i["screening_id"]: i["blocked_reason"] for i in items}
    # The blocked item is reported and the one cap slot still goes to the
    # unblocked item.
    assert "already_applied" in reasons.values()
    assert "" in reasons.values()


def test_cap_accounts_for_applications_already_submitted_this_run(data_dir):
    """A second get_approved_applications call within the same run must not
    reset the cap: an item this run already submitted no longer sits in the
    approved queue, so the cap has to be seeded from the ledger, not just
    from what the current call's own loop reclaims."""
    _with_letter(company="Already", url="https://already.example/jobs/1")
    apps.create(
        {
            "company": "Already",
            "application_url": "https://already.example/jobs/1",
            "submitted": True,
            "run_id": "run-a",
        }
    )
    _with_letter(company="NotYet1", url="https://notyet1.example/jobs/1")
    _with_letter(company="NotYet2", url="https://notyet2.example/jobs/1")

    items = get_approved_applications(run_id="run-a", limit=2)
    unblocked = [i for i in items if not i["blocked_reason"]]
    assert len(unblocked) <= 1


def test_cap_seeding_is_scoped_to_its_own_run_id(data_dir):
    """A different run_id's cap must not be affected by another run's
    already-submitted applications."""
    _with_letter(company="Already", url="https://already.example/jobs/1")
    apps.create(
        {
            "company": "Already",
            "application_url": "https://already.example/jobs/1",
            "submitted": True,
            "run_id": "run-a",
        }
    )
    _with_letter(company="NotYet1", url="https://notyet1.example/jobs/1")
    _with_letter(company="NotYet2", url="https://notyet2.example/jobs/1")

    items = get_approved_applications(run_id="run-b", limit=2)
    unblocked = [i for i in items if not i["blocked_reason"]]
    assert len(unblocked) == 2


def test_expired_lease_is_reclaimable_live_lease_is_not(data_dir):
    s = _with_letter(company="Lease Co", url="https://lease.example/jobs/1")

    store.claim_for_run(s.id, "run-live", lease_seconds=900)
    # A live lease held by a different run: not returned to run-other.
    items = get_approved_applications(run_id="run-other")
    assert items == []

    # Simulate an expired lease.
    store.claim_for_run(s.id, "run-live", lease_seconds=-1)
    items = get_approved_applications(run_id="run-later")
    assert [i["screening_id"] for i in items] == [s.id]
    assert items[0]["claimed_by_run"] == "run-later"


def test_login_required_blocker_consumes_no_cap_budget(data_dir):
    """A login-walled item is reported but never claimed, and the cap slot
    still goes to an unblocked item."""
    s1 = _with_letter(company="Login Wall Co", url="https://login.example/jobs/1")
    store.record_apply_failure(
        s1.id, "sign-in required", blocker="login_required",
        signin_url="https://login.example/login"
    )
    s2 = _with_letter(company="Fresh Co", url="https://fresh.example/jobs/1")

    items = get_approved_applications(run_id="run-blocked", limit=1)
    reasons = {i["screening_id"]: i["blocked_reason"] for i in items}
    # The login-required item is reported and the one cap slot still goes to
    # the unblocked item.
    assert "login_required" in reasons.values()
    assert "" in reasons.values()
    # Both items are in the list, but only the unblocked one is claimed.
    claimed_ids = {i["screening_id"] for i in items if i["claimed_by_run"]}
    assert s2.id in claimed_ids
    assert s1.id not in claimed_ids
