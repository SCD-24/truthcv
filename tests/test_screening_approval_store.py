"""Approval state on the Screening record and the store functions that write it."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

import truthcv.domain.screening.cooldown as cooldown_module
import truthcv.domain.screening.store as store
from truthcv.domain.screening.model import APPROVAL_VALUES, Screening


def test_approval_fields_default_to_empty():
    s = Screening()
    assert s.approval == ""
    assert s.apply_attempts == 0
    assert s.apply_error == ""


def test_approval_fields_are_not_editable():
    """EDITABLE is what the agent's record_screening can set. If approval is in
    it, the agent can approve its own applications."""
    assert "approval" not in Screening.EDITABLE
    assert "apply_attempts" not in Screening.EDITABLE
    assert "apply_error" not in Screening.EDITABLE


def test_approval_values():
    assert APPROVAL_VALUES == ("", "pending", "approved", "rejected", "applied")


def test_round_trip_preserves_approval():
    s = Screening(id="x", approval="approved", apply_attempts=2, apply_error="boom")
    assert Screening.from_dict(s.to_dict()) == s


def test_deferred_create_becomes_pending(data_dir):
    s = store.create({"company": "Contoso", "role": "Staff", "verdict": "deferred"})
    assert s.approval == "pending"


def test_rejected_create_is_not_an_approval_item(data_dir):
    s = store.create({"company": "Soylent", "role": "Staff", "verdict": "rejected"})
    assert s.approval == ""


def test_caller_cannot_set_approval_through_create(data_dir):
    """The agent's record_screening(**fields) lands here."""
    s = store.create({"company": "X", "verdict": "rejected", "approval": "approved"})
    assert s.approval == ""


def test_caller_cannot_set_approval_through_update(data_dir):
    s = store.create({"company": "X", "verdict": "deferred"})
    store.update(s.id, {"approval": "approved", "company": "Y"})
    reloaded = store.get(s.id)
    assert reloaded.approval == "pending"
    assert reloaded.company == "Y"


def test_set_approval(data_dir):
    s = store.create({"company": "Contoso", "verdict": "deferred"})
    updated = store.set_approval(s.id, "approved")
    assert updated.approval == "approved"
    assert store.get(s.id).approval == "approved"


def test_set_approval_unknown_id_returns_none(data_dir):
    assert store.set_approval("nope", "approved") is None


def test_set_approval_rejects_bad_value(data_dir):
    s = store.create({"company": "Contoso", "verdict": "deferred"})
    with pytest.raises(ValueError):
        store.set_approval(s.id, "yes-please")


def _deferred(company: str):
    return store.create({"company": company, "verdict": "deferred"})


def _same_posting_pair(url: str):
    """Two records for one posting: a rejected verdict (no approval yet) per profile."""
    base = {"company": "Contoso", "role": "Staff", "url": url, "verdict": "rejected"}
    return tuple(store.create_or_get({**base, "profile": p})[0] for p in ("P1", "P2"))


def test_set_approval_many_matches_sequential(data_dir, monkeypatch):
    _same_role_days(monkeypatch, 30)
    url = "https://example.com/jobs/1"
    a, b = _same_posting_pair(url)
    c = _deferred("C")
    plan = [(a.id, "approved"), (b.id, "approved"), ("nope", "approved"), (c.id, "rejected")]
    batch = store.set_approval_many(plan)

    seq = []
    for sid, approval in plan:
        try:
            seq.append((sid, store.set_approval(sid, approval)))
        except store.ApprovalConflict as exc:
            seq.append((sid, exc))
    # Replaying sequentially on the settled state yields the same outcome kinds.
    assert [sid for sid, _ in batch] == [sid for sid, _ in plan]
    assert [type(o) for _, o in batch] == [Screening, store.ApprovalConflict, type(None), Screening]
    assert [type(o) for _, o in seq] == [type(o) for _, o in batch]


def test_set_approval_many_equals_sequential_on_identical_fixtures(data_dir, monkeypatch):
    _same_role_days(monkeypatch, 30)
    a, c = _deferred("A"), _deferred("C")
    plan = [(a.id, "approved"), (c.id, "rejected")]
    batch = store.set_approval_many(plan)
    after_batch = [(s.id, s.approval, bool(s.cooldown_expires)) for s in store.load_all()]
    for sid, _ in plan:
        store.set_approval(sid, "pending")
    for sid, approval in plan:
        store.set_approval(sid, approval)
    after_seq = [(s.id, s.approval, bool(s.cooldown_expires)) for s in store.load_all()]
    assert after_batch == after_seq
    assert [o.approval for _, o in batch] == ["approved", "rejected"]


def test_set_approval_many_writes_once(data_dir, monkeypatch):
    ids = [_deferred(n).id for n in "ABC"]
    calls = []
    real = store._write_all
    monkeypatch.setattr(store, "_write_all", lambda s: (calls.append(1), real(s))[1])
    store.set_approval_many([(i, "approved") for i in ids])
    assert len(calls) == 1


def test_set_approval_many_intra_batch_conflict(data_dir):
    url = "https://example.com/jobs/2"
    a, b = _same_posting_pair(url)
    (_, first), (_, second) = store.set_approval_many([(a.id, "approved"), (b.id, "approved")])
    assert first.approval == "approved"
    assert isinstance(second, store.ApprovalConflict)
    assert store.get(a.id).approval == "approved"
    assert store.get(b.id).approval == ""


def test_set_approval_many_unknown_id_does_not_fail_others(data_dir):
    a = _deferred("A")
    results = store.set_approval_many([("nope", "approved"), (a.id, "approved")])
    assert results[0] == ("nope", None)
    assert results[1][1].approval == "approved"
    assert store.get(a.id).approval == "approved"


def test_set_approval_many_bad_value_writes_nothing(data_dir, monkeypatch):
    a = _deferred("A")
    before = store.screenings_path().read_text(encoding="utf-8")

    def boom(_):
        raise AssertionError("must not write")

    monkeypatch.setattr(store, "_write_all", boom)
    with pytest.raises(ValueError):
        store.set_approval_many([(a.id, "approved"), (a.id, "yes-please")])
    assert store.screenings_path().read_text(encoding="utf-8") == before


def test_set_approval_many_no_change_does_not_write(data_dir, monkeypatch):
    monkeypatch.setattr(store, "_write_all", lambda _: pytest.fail("wrote"))
    assert store.set_approval_many([("nope", "approved")]) == [("nope", None)]


def test_set_approval_many_reject_stamps_cooldown(data_dir, monkeypatch):
    _same_role_days(monkeypatch, 30)
    s = store.create({"company": "Contoso", "role": "Staff", "verdict": "deferred"})
    [(_, rejected)] = store.set_approval_many([(s.id, "rejected")])
    assert datetime.fromisoformat(rejected.cooldown_expires) > datetime.now(timezone.utc)
    assert store.get(s.id).cooldown_expires == rejected.cooldown_expires


_BLOCK_PREFIX = "Company is on the blocklist. "


def _block_patch(s: Screening) -> dict:
    return {
        "verdict": "rejected",
        "failing_criterion": "company_blocked",
        "reason": (_BLOCK_PREFIX + (s.reason or "")).rstrip(),
    }


def _queue_fixture():
    """Pending + approved Zalando, a pending other company, an applied Zalando."""
    base = {"role": "Staff", "verdict": "deferred", "reason": "fits"}
    pending = store.create({**base, "company": "Zalando"})
    approved = store.set_approval(store.create({**base, "company": "Zalando SE"}).id, "approved")
    other = store.create({**base, "company": "Contoso"})
    applied = store.set_approval(store.create({**base, "company": "Zalando GmbH"}).id, "applied")
    return pending, approved, other, applied


def _is_zalando(s: Screening) -> bool:
    return s.company.startswith("Zalando")


def _fields(s: Screening) -> dict:
    d = s.to_dict()
    d.pop("updated_at")
    d.pop("cooldown_expires")
    return d


def test_reject_queued_where_equals_sequential_update_and_set_approval(data_dir, monkeypatch):
    _same_role_days(monkeypatch, 30)
    pending, approved, _, _ = _queue_fixture()
    seeded = store.screenings_path().read_text(encoding="utf-8")
    rejected = store.reject_queued_where(_is_zalando, _block_patch)
    after_batch = {s.id: s for s in store.load_all()}
    assert [s.id for s in rejected] == [pending.id, approved.id]

    store.screenings_path().write_text(seeded, encoding="utf-8")
    for s in store.load_all():
        if s.id in (pending.id, approved.id):
            store.update(s.id, _block_patch(s))
            store.set_approval(s.id, "rejected")
    for s in store.load_all():
        assert _fields(s) == _fields(after_batch[s.id])
        assert bool(s.cooldown_expires) == bool(after_batch[s.id].cooldown_expires)
    assert after_batch[pending.id].reason == _BLOCK_PREFIX + "fits"
    assert after_batch[pending.id].approval == "rejected"
    assert after_batch[pending.id].failing_criterion == "company_blocked"


def test_reject_queued_where_leaves_other_records_untouched(data_dir):
    _, _, other, applied = _queue_fixture()
    store.reject_queued_where(_is_zalando, _block_patch)
    assert store.get(other.id) == other
    assert store.get(applied.id) == applied


def test_reject_queued_where_writes_once(data_dir, monkeypatch):
    _queue_fixture()
    calls = []
    real = store._write_all
    monkeypatch.setattr(store, "_write_all", lambda s: (calls.append(1), real(s))[1])
    store.reject_queued_where(_is_zalando, _block_patch)
    assert len(calls) == 1


def test_reject_queued_where_no_match_does_not_write(data_dir, monkeypatch):
    _queue_fixture()
    monkeypatch.setattr(store, "_write_all", lambda _: pytest.fail("wrote"))
    assert store.reject_queued_where(lambda s: False, _block_patch) == []


def test_reject_queued_where_stamps_cooldown(data_dir, monkeypatch):
    _same_role_days(monkeypatch, 30)
    pending, *_ = _queue_fixture()
    [rejected, _] = store.reject_queued_where(_is_zalando, _block_patch)
    assert datetime.fromisoformat(rejected.cooldown_expires) > datetime.now(timezone.utc)
    assert store.get(pending.id).cooldown_expires == rejected.cooldown_expires


def test_record_apply_failure_increments_and_keeps_approval(data_dir):
    s = store.create({"company": "Contoso", "verdict": "deferred"})
    store.set_approval(s.id, "approved")
    store.record_apply_failure(s.id, "browser died")
    store.record_apply_failure(s.id, "form 404")
    reloaded = store.get(s.id)
    assert reloaded.apply_attempts == 2
    assert reloaded.apply_error == "form 404"
    assert reloaded.approval == "approved"


def test_clear_apply_failure_empties_error_fields(data_dir):
    s = store.create({"company": "Contoso", "verdict": "deferred"})
    store.set_approval(s.id, "approved")
    store.record_apply_failure(
        s.id, "outside allowed roots", blocker="login_required", signin_url="https://x/signin"
    )
    updated = store.clear_apply_failure(s.id)
    assert updated.apply_error == ""
    assert updated.apply_blocker == ""
    assert updated.signin_url == ""
    # Approval and the attempt count are history, not part of what a cleared
    # error touches.
    assert updated.approval == "approved"
    assert updated.apply_attempts == 1
    reloaded = store.get(s.id)
    assert reloaded.apply_error == ""
    assert reloaded.apply_attempts == 1


def test_clear_apply_failure_unknown_id_returns_none(data_dir):
    assert store.clear_apply_failure("nope") is None


def test_mark_applied(data_dir):
    s = store.create({"company": "Contoso", "verdict": "deferred"})
    store.set_approval(s.id, "approved")
    assert store.mark_applied(s.id).approval == "applied"


def _approved(company: str, url: str = ""):
    s = store.create({"company": company, "verdict": "deferred", "url": url})
    store.set_approval(s.id, "approved")
    return s


def _block(monkeypatch, *names: str) -> None:
    from truthcv.domain.agentconfig.store import AgentConfig

    monkeypatch.setattr(store, "_agent_config_load", lambda: AgentConfig(blocked_companies=list(names)))


def test_claims_refused_for_blocked_company(data_dir, monkeypatch):
    s = _approved("Zalando")
    _block(monkeypatch, "Zalando")
    assert store._apply_refusal(s) == "company_blocked"
    assert store.claim_for_apply(s.id) is None
    assert store.claim_for_run(s.id, "run-1", 60) is None


def test_mark_applied_retires_blocked_company(data_dir, monkeypatch):
    """mark_applied runs after the submission: a company blocked after the
    item was claimed (and swept to rejected) must still end up 'applied'."""
    s = _approved("Zalando")
    _block(monkeypatch, "Zalando")
    store.set_approval(s.id, "rejected")
    assert store.mark_applied(s.id).approval == "applied"


def test_blocked_company_matches_legal_suffix(data_dir, monkeypatch):
    s = _approved("Zalando SE")
    _block(monkeypatch, "Zalando")
    assert store.claim_for_apply(s.id) is None


def test_unblocked_company_still_claimable(data_dir, monkeypatch):
    s = _approved("Contoso")
    _block(monkeypatch, "Zalando")
    assert store.claim_for_run(s.id, "run-1", 60).claimed_by_run == "run-1"
    assert store.claim_for_apply(s.id).approval == "applied"


def test_already_applied_outranks_company_blocked(data_dir, monkeypatch):
    s = _approved("Zalando")
    store.mark_applied(s.id)
    _block(monkeypatch, "Zalando")
    assert store._apply_refusal(store.load_all()[0]) == "already_applied"


def _rejected_by_operator(company: str, role: str):
    s = store.create({"company": company, "role": role, "verdict": "deferred"})
    return store.set_approval(s.id, "rejected")


def _same_role_days(monkeypatch, days: int) -> None:
    monkeypatch.setattr(cooldown_module, "same_role_cooldown_days", lambda: days)


def test_operator_rejection_stamps_future_cooldown(monkeypatch):
    _same_role_days(monkeypatch, 30)
    rejected = _rejected_by_operator("Contoso", "Staff Engineer")
    assert datetime.fromisoformat(rejected.cooldown_expires) > datetime.now(timezone.utc)
    assert store.get(rejected.id).cooldown_expires == rejected.cooldown_expires
    status = cooldown_module.cooldown("Contoso", "Staff Engineer")
    assert status.in_cooldown
    assert status.window == "same_role"


def test_operator_rejection_cooldown_is_role_scoped(monkeypatch):
    _same_role_days(monkeypatch, 30)
    _rejected_by_operator("Contoso", "Staff Engineer")
    assert not cooldown_module.cooldown("Contoso", "Designer").in_cooldown


def test_unreject_clears_cooldown(monkeypatch):
    _same_role_days(monkeypatch, 30)
    rejected = _rejected_by_operator("Contoso", "Staff Engineer")
    restored = store.set_approval(rejected.id, "pending")
    assert restored.cooldown_expires == ""
    assert not cooldown_module.cooldown("Contoso", "Staff Engineer").in_cooldown


def test_zero_day_window_leaves_no_active_cooldown(monkeypatch):
    _same_role_days(monkeypatch, 0)
    rejected = _rejected_by_operator("Contoso", "Staff Engineer")
    assert rejected.cooldown_expires == ""
    assert not cooldown_module.cooldown("Contoso", "Staff Engineer").in_cooldown


def test_operator_rejection_cooldown_ignores_gender_marker(monkeypatch):
    _same_role_days(monkeypatch, 30)
    _rejected_by_operator("Contoso", "Data Engineer (m/w/d)")
    assert cooldown_module.cooldown("Contoso", "Data Engineer").in_cooldown
    assert not cooldown_module.cooldown("Contoso", "Senior Data Engineer").in_cooldown


def test_operator_rejection_of_plain_role_covers_marked_listing(monkeypatch):
    _same_role_days(monkeypatch, 30)
    _rejected_by_operator("Contoso", "Data Engineer")
    assert cooldown_module.cooldown("Contoso", "Data Engineer (m/w/d)").in_cooldown


def _legacy_rejection(company: str, role: str, days_ago: int, by: str = "operator"):
    """A rejection as stored before cooldown_expires was stamped: expiry blank."""
    rec = store.create({"company": company, "role": role, "verdict": "deferred"})
    if by == "operator":
        store.set_approval(rec.id, "rejected")
    records = store.load_all()
    for r in records:
        r.cooldown_expires = ""
        r.updated_at = (datetime.now(timezone.utc) - timedelta(days=days_ago)).isoformat()
    store._write_all(records)
    return rec


def test_legacy_operator_rejection_is_in_cooldown_for_its_role_only(monkeypatch):
    _same_role_days(monkeypatch, 30)
    _legacy_rejection("Contoso", "Staff Engineer", days_ago=1)
    status = cooldown_module.cooldown("Contoso", "Staff Engineer")
    assert status.in_cooldown
    assert status.window == "same_role"
    assert not cooldown_module.cooldown("Contoso", "Designer").in_cooldown


def test_legacy_operator_rejection_older_than_window_is_not_in_cooldown(monkeypatch):
    _same_role_days(monkeypatch, 30)
    _legacy_rejection("Contoso", "Staff Engineer", days_ago=31)
    assert not cooldown_module.cooldown("Contoso", "Staff Engineer").in_cooldown


def test_legacy_operator_rejection_with_zero_day_window_gives_none(monkeypatch):
    _same_role_days(monkeypatch, 0)
    _legacy_rejection("Contoso", "Staff Engineer", days_ago=1)
    assert not cooldown_module.cooldown("Contoso", "Staff Engineer").in_cooldown


def test_agent_rejection_without_expiry_gives_none(monkeypatch):
    _same_role_days(monkeypatch, 30)
    _legacy_rejection("Contoso", "Staff Engineer", days_ago=1, by="agent")
    assert not cooldown_module.cooldown("Contoso", "Staff Engineer").in_cooldown


def test_stamped_operator_rejection_keeps_its_own_expiry(monkeypatch):
    _same_role_days(monkeypatch, 30)
    rejected = _rejected_by_operator("Contoso", "Staff Engineer")
    records = store.load_all()
    records[0].updated_at = (datetime.now(timezone.utc) - timedelta(days=365)).isoformat()
    store._write_all(records)
    status = cooldown_module.cooldown("Contoso", "Staff Engineer")
    assert status.in_cooldown
    assert status.expires == datetime.fromisoformat(rejected.cooldown_expires).isoformat()


def test_clear_rejected_keeps_updated_at_and_derived_cooldown(monkeypatch):
    _same_role_days(monkeypatch, 30)
    rec = _legacy_rejection("Contoso", "Staff Engineer", days_ago=29)
    before = store.get(rec.id).updated_at
    assert store.clear_rejected() == 1
    assert store.get(rec.id).updated_at == before
    assert cooldown_module.cooldown("Contoso", "Staff Engineer").in_cooldown
