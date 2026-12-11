"""Semi-auto queues a posting the agent would otherwise apply to.

Enforced in the store rather than the prompt, for the same reason a `deferred`
verdict is: record_screening(**fields) reaches create() directly, so a model
that ignores its instructions still cannot put a posting past the operator.
"""

from __future__ import annotations

import pytest

import truthcv.domain.agentconfig.store as config_store
import truthcv.domain.applications as app_store
import truthcv.domain.screening.jev as jev
import truthcv.domain.screening.store as store
from truthcv.adapters.mcp import tools_ledger
from truthcv.domain.agentconfig.workmode import LocationRule
from truthcv.services import screenings as screening_service


def _set_mode(mode: str) -> None:
    config_store.save(config_store.AgentConfig(mode=mode))


def _long_posting_text(role: str, company: str) -> str:
    """A realistic posting body comfortably over the MIN_POSTING_TEXT_CHARS floor."""
    return (
        f"{role} at {company}. Remote. We are looking for an experienced "
        "engineer to join our platform team, designing, building and "
        "operating services that power our product. You will work closely "
        "with product managers and designers to ship reliable software. "
        "Requirements: strong experience with distributed systems, a track "
        "record of shipping production software, and excellent communication "
        "skills. We offer a competitive salary, remote-friendly culture, and "
        "a generous learning budget for every member of the team."
    )


def _enable_profile(
    name: str = "default",
    salary_floor=None,
    employment_country=None,
    rejected_role_types=None,
    eor_allowed=None,
) -> None:
    """Save an agent config with one ENABLED JobProfile carrying hard requirements.

    Mirrors ``tests/test_agent_mcp.py``'s own ``_enable_profile`` helper, kept
    local to this file to avoid coupling the two test modules. Rejected role
    types are shared criteria, so they are set on the config, not the profile.
    """
    cfg = config_store.load()
    cfg.rejected_role_types = rejected_role_types or []
    cfg.profiles = [
        config_store.JobProfile(
            name=name,
            enabled=True,
            salary_floor=salary_floor,
            employment_country=employment_country,
            eor_allowed=eor_allowed,
        )
    ]
    config_store.save(cfg)


def test_passed_is_queued_in_semi(data_dir):
    _set_mode("semi")
    s = store.create({"company": "Contoso Labs", "verdict": "passed"})
    assert s.approval == "pending"


def test_passed_is_not_queued_in_full(data_dir):
    _set_mode("full")
    s = store.create({"company": "Contoso Labs", "verdict": "passed"})
    assert s.approval == ""


def test_deferred_is_queued_in_both_modes(data_dir):
    _set_mode("full")
    assert store.create({"company": "A", "verdict": "deferred"}).approval == "pending"
    _set_mode("semi")
    assert store.create({"company": "B", "verdict": "deferred"}).approval == "pending"


def test_rejected_is_never_queued(data_dir):
    _set_mode("semi")
    assert store.create({"company": "A", "verdict": "rejected"}).approval == ""


def test_posting_text_and_posted_date_round_trip(data_dir):
    s = store.create(
        {
            "company": "Contoso Labs",
            "verdict": "passed",
            "posting_text": "Staff AI Engineer. Germany (Remote). EUR 100k-130k.",
            "posted_date": "2026-08-20",
        }
    )
    loaded = store.get(s.id)
    assert loaded.posting_text.startswith("Staff AI Engineer")
    assert loaded.posted_date == "2026-08-20"


def test_approval_still_cannot_be_set_by_a_caller(data_dir):
    """The invariant the whole approval boundary rests on."""
    s = store.create({"company": "A", "verdict": "rejected", "approval": "approved"})
    assert s.approval == ""


def test_downgrades_verdict_on_salary_floor_contradiction(data_dir):
    """A posting's stated salary below the profile's salary_floor downgrades
    the verdict to rejected with failing_criterion='salary_floor'."""
    _enable_profile(salary_floor=100000)
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/below-floor",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
        salary_stated="$80,000",
    )
    assert s["verdict"] == "rejected"
    assert s["failing_criterion"] == "salary_floor"
    assert s["approval"] != "pending"


def test_downgrades_verdict_on_employment_country_contradiction(data_dir):
    """A posting's stated employment country conflicting with the profile's
    downgrades the verdict to rejected with failing_criterion='employment_country'."""
    _enable_profile(employment_country="Germany")
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/wrong-country",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
        employment_country_stated="France",
    )
    assert s["verdict"] == "rejected"
    assert s["failing_criterion"] == "employment_country"
    assert s["approval"] != "pending"


def test_downgrades_verdict_on_rejected_role_type_contradiction(data_dir):
    """A posting's stated role type matching one of the profile's rejected
    types downgrades to rejected with failing_criterion='rejected_role_types'."""
    _enable_profile(rejected_role_types=["contract"])
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/rejected-role-type",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
        role_type_stated="Contract",
    )
    assert s["verdict"] == "rejected"
    assert s["failing_criterion"] == "rejected_role_types"
    assert s["approval"] != "pending"


def test_downgrades_verdict_on_eor_contradiction(data_dir):
    """A profile disallowing EOR/PEO employment with a posting stating one is
    required downgrades to rejected with failing_criterion='eor_allowed'."""
    _enable_profile(eor_allowed=False)
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/eor-required",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
        eor_stated="yes",
    )
    assert s["verdict"] == "rejected"
    assert s["failing_criterion"] == "eor_allowed"
    assert s["approval"] != "pending"


def test_omitted_new_evidence_never_downgrades(data_dir):
    """Leaving the four new evidence fields blank never downgrades a verdict,
    even when the profile sets every one of the hard requirements they check."""
    _enable_profile(
        salary_floor=100000,
        employment_country="Germany",
        rejected_role_types=["contract"],
        eor_allowed=False,
    )
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/no-new-evidence",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
    )
    assert s["verdict"] == "passed"
    assert s["failing_criterion"] == ""


def test_jev_enabled_downgrades_verdict_with_jev_prefixed_reason(data_dir, monkeypatch):
    """With Jev enabled and mocked to report a failure, a deterministically
    compatible posting is still downgraded, with the reason prefixed 'Jev: '."""
    _enable_profile()
    monkeypatch.setattr(jev, "enabled", lambda: True)
    monkeypatch.setattr(
        jev,
        "evaluate_hard_requirements",
        lambda profile, posting_text, shared: [("remote_model", "Jev flagged this posting.")],
    )
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/jev-flagged",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
    )
    assert s["verdict"] == "rejected"
    assert s["failing_criterion"] == "remote_model"
    assert s["reason"].startswith("Jev: ")
    assert s["approval"] != "pending"


def test_jev_raising_leaves_deterministic_verdict_standing(data_dir, monkeypatch):
    """A Jev call that raises never blocks a deterministically compatible
    verdict — the exception is swallowed and the passed verdict stands."""
    _enable_profile()
    monkeypatch.setattr(jev, "enabled", lambda: True)

    def _boom(profile, posting_text, shared):
        raise RuntimeError("Jev transport exploded")

    monkeypatch.setattr(jev, "evaluate_hard_requirements", _boom)
    s = tools_ledger.record_screening(
        url="https://jobs.example.com/postings/jev-explodes",
        role="Data Engineer",
        company="ExampleCo",
        verdict="passed",
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement="remote",
    )
    assert s["verdict"] == "passed"
    assert s["failing_criterion"] == ""


def _enable_area_profile() -> None:
    """Save one enabled profile and shared rules allowing hybrid and on-site work in Karlsruhe only."""
    cfg = config_store.load()
    cfg.location_rules = [LocationRule(areas=["Karlsruhe"], work_modes=["hybrid", "on_site"])]
    cfg.profiles = [config_store.JobProfile(name="default", enabled=True)]
    config_store.save(cfg)


def _record_hybrid(
    slug: str,
    location_stated: str | None,
    remote_arrangement: str = "hybrid",
    verdict: str = "passed",
    **extra,
) -> tuple:
    """Record a hybrid posting through the service; optionally with a location."""
    kwargs = {} if location_stated is None else {"location_stated": location_stated}
    kwargs.update(extra)
    return screening_service.record_screening_verdict(
        url=f"https://jobs.example.com/postings/{slug}",
        role="Data Engineer",
        company="ExampleCo",
        verdict=verdict,
        posting_text=_long_posting_text("Data Engineer", "ExampleCo"),
        profile="default",
        remote_arrangement=remote_arrangement,
        **kwargs,
    )


def test_hybrid_outside_rule_areas_is_rejected_for_location(data_dir):
    _enable_area_profile()
    s, _ = _record_hybrid("hybrid-munich", "Munich, Germany")
    assert s.verdict == "rejected"
    assert s.failing_criterion == "location"
    assert s.approval != "pending"
    assert s.location_stated == "munich, germany"


def test_hybrid_without_stated_location_is_held_for_review(data_dir):
    _set_mode("semi")
    _enable_area_profile()
    s, _ = _record_hybrid("hybrid-unstated", None)
    assert s.verdict == "deferred"
    assert s.approval == "pending"
    assert "held for your review" in s.reason


@pytest.mark.parametrize(
    ("verdict", "extra", "criterion"),
    [
        ("passed", {}, "location"),
        ("deferred", {}, "location"),
        ("rejected", {"failing_criterion": "Remote model"}, "remote_model"),
    ],
)
def test_unstated_arrangement_with_outside_location_is_rejected_not_held(
    data_dir, verdict, extra, criterion
):
    _set_mode("semi")
    _enable_area_profile()
    s, _ = _record_hybrid("unstated-berlin", "Berlin", "unstated", verdict, **extra)
    assert s.verdict == "rejected"
    assert s.approval != "pending"
    assert s.failing_criterion == criterion
    assert "held for your review" not in s.reason


@pytest.mark.parametrize("verdict", ["passed", "deferred"])
def test_unstated_arrangement_in_listed_area_is_not_location_rejected(data_dir, verdict):
    _set_mode("semi")
    _enable_area_profile()
    s, _ = _record_hybrid("unstated-karlsruhe", "Karlsruhe", "unstated", verdict)
    assert s.failing_criterion != "location"
    assert s.verdict == verdict


def test_unstated_arrangement_without_location_stays_held(data_dir):
    _set_mode("semi")
    _enable_area_profile()
    s, _ = _record_hybrid(
        "unstated-nowhere", None, "unstated", "rejected", failing_criterion="Remote model"
    )
    assert s.verdict == "deferred"
    assert s.approval == "pending"
    assert s.failing_criterion == ""


def test_hybrid_in_listed_area_queues(data_dir):
    _set_mode("semi")
    _enable_area_profile()
    s, _ = _record_hybrid("hybrid-karlsruhe", "Karlsruhe, Germany")
    assert s.verdict == "passed"
    assert s.failing_criterion == ""
    assert s.approval == "pending"



def _record_passed(slug: str, role: str = "Data Engineer", company: str = "AppliedCo") -> tuple:
    """Record a 'passed' remote posting through the agent's service path."""
    return screening_service.record_screening_verdict(
        url=f"https://jobs.example.com/postings/{slug}",
        role=role,
        company=company,
        verdict="passed",
        posting_text=_long_posting_text(role, company),
        profile="default",
        remote_arrangement="remote",
    )


def _assert_cooldown_rejected(s) -> None:
    """The record was downgraded by the cooldown gate and never queued."""
    assert s.verdict == "rejected"
    assert s.failing_criterion == "cooldown"
    assert s.reason.startswith("In cooldown")
    assert s.approval != "pending"


def test_applied_job_seen_under_new_url_is_rejected_for_cooldown(data_dir):
    _set_mode("semi")
    _enable_profile()
    app_store.create({"company": "AppliedCo GmbH", "role": "Data Engineer"})
    s, created = _record_passed("applied-relisted")
    assert created
    _assert_cooldown_rejected(s)


def test_rejected_job_relisted_with_gender_marker_is_rejected_for_cooldown(data_dir):
    _set_mode("semi")
    _enable_profile()
    first, _ = _record_passed("original-link")
    store.set_approval(first.id, "rejected")
    s, created = _record_passed("marked-relisting", role="Data Engineer (m/f/d)")
    assert created
    _assert_cooldown_rejected(s)


def test_operator_rejected_job_seen_under_new_url_is_rejected_for_cooldown(data_dir):
    _set_mode("semi")
    _enable_profile()
    first, _ = _record_passed("original-link")
    store.set_approval(first.id, "rejected")
    s, created = _record_passed("relisted-link")
    assert created
    _assert_cooldown_rejected(s)


def test_same_url_still_returns_its_own_existing_record(data_dir):
    _set_mode("semi")
    _enable_profile()
    first, _ = _record_passed("original-link")
    store.set_approval(first.id, "rejected")
    again, created = _record_passed("original-link")
    assert not created
    assert again.id == first.id


def test_other_role_at_rejected_company_still_queues(data_dir):
    _set_mode("semi")
    _enable_profile()
    first, _ = _record_passed("original-link")
    store.set_approval(first.id, "rejected")
    s, _ = _record_passed("other-role", role="Platform Engineer")
    assert s.verdict == "passed"
    assert s.approval == "pending"


def test_cooldown_gate_leaves_rejections_and_blockers_alone(data_dir):
    _set_mode("semi")
    _enable_profile()
    app_store.create({"company": "AppliedCo", "role": "Data Engineer"})
    rejected, _ = screening_service.record_screening_verdict(
        url="https://jobs.example.com/postings/already-rejected",
        role="Data Engineer",
        company="AppliedCo",
        verdict="rejected",
        failing_criterion="salary_floor",
        reason="Too low.",
    )
    assert rejected.failing_criterion == "salary_floor"
    assert rejected.reason == "Too low."
    blocked, _ = screening_service.record_screening_verdict(
        url="https://jobs.example.com/postings/needs-login",
        role="Data Engineer",
        company="AppliedCo",
        verdict="passed",
        screening_blocker="login_required",
    )
    assert blocked.screening_blocker == "login_required"
    assert blocked.failing_criterion != "cooldown"


def test_company_without_history_still_queues(data_dir):
    _set_mode("semi")
    _enable_profile()
    s, _ = _record_passed("fresh-company", company="FreshCo")
    assert s.verdict == "passed"
    assert s.approval == "pending"


def test_post_path_is_not_cooldown_gated(data_dir):
    _set_mode("semi")
    app_store.create({"company": "AppliedCo", "role": "Data Engineer"})
    s, _ = screening_service.create_screening(
        {
            "url": "https://jobs.example.com/postings/manual",
            "role": "Data Engineer",
            "company": "AppliedCo",
            "verdict": "passed",
        }
    )
    assert s.verdict == "passed"
    assert s.approval == "pending"


def test_clear_rejected_hides_one_category_then_all_and_keeps_records(data_dir):
    _set_mode("semi")
    _enable_profile()
    agent, _ = screening_service.record_screening_verdict(
        url="https://jobs.example.com/postings/agent-rejected",
        role="Data Engineer",
        company="AgentCo",
        verdict="rejected",
        failing_criterion="salary_floor",
        reason="Too low.",
    )
    operator, _ = _record_passed("operator-rejected", company="OperatorCo")
    store.set_approval(operator.id, "rejected")
    assert screening_service.clear_rejected("salary_floor") == 1
    page = screening_service.rejected_page(50, 0, store.REJECTED_ALL)
    assert [r.screening.id for r in page.rows] == [operator.id]
    assert screening_service.clear_rejected(store.REJECTED_ALL) == 1
    assert screening_service.rejected_page(50, 0, store.REJECTED_ALL).total == 0
    assert {s.id for s in screening_service.list_screenings()} == {agent.id, operator.id}
