"""truthcv/domain/jobfeeds/arbeitnow.py: client-side matching, pagination, and failure handling."""

from __future__ import annotations

import time
from datetime import datetime, timezone

import httpx
import pytest

from truthcv.domain.agentconfig.store import JobProfile
from truthcv.domain.agentconfig.workmode import HYBRID, ON_SITE, REMOTE, LocationRule, SharedCriteria
from truthcv.domain.jobfeeds import arbeitnow as an

NOW = datetime(2026, 8, 27, 12, 0, 0, tzinfo=timezone.utc)
NOW_TS = int(NOW.timestamp())


def _profile(**kwargs) -> JobProfile:
    base = {"name": "p", "enabled": True, "keywords": ["platform engineer"]}
    base.update(kwargs)
    return JobProfile(**base)


def _job(**kwargs) -> dict:
    base = {
        "slug": "acme-platform-engineer",
        "company_name": "Acme",
        "title": "Senior Platform Engineer",
        "description": "<p>Great role</p>",
        "remote": True,
        "url": "https://www.arbeitnow.com/view/acme-platform-engineer",
        "tags": ["kubernetes"],
        "job_types": ["Full-time"],
        "location": "Berlin",
        "created_at": NOW_TS - 3600,
    }
    base.update(kwargs)
    return base


_REAL_CLIENT = httpx.Client


def _client(handler):
    class Patched(_REAL_CLIENT):  # type: ignore[misc,valid-type]
        def __init__(self, *args, **kw):
            kw["transport"] = httpx.MockTransport(handler)
            super().__init__(*args, **kw)

    return Patched


@pytest.fixture()
def mock_http(monkeypatch):
    def install(handler):
        monkeypatch.setattr(httpx, "Client", _client(handler))

    return install


def _page(data, next_url=None):
    return httpx.Response(200, json={"data": data, "links": {"next": next_url}, "meta": {}})


def test_keyword_match_on_title_or_tags(mock_http):
    mock_http(lambda r: _page([_job(title="Backend Dev", tags=["platform engineer"])]))
    result = an.fetch_postings([_profile()], now=NOW)
    assert result.error == ""
    assert len(result.postings) == 1
    assert result.postings[0].source == "arbeitnow"
    assert result.postings[0].company == "Acme"


def test_no_keyword_match_yields_no_postings(mock_http):
    mock_http(lambda r: _page([_job(title="Sales Rep", tags=["sales"])]))
    result = an.fetch_postings([_profile()], now=NOW)
    assert result.postings == []
    assert result.error == ""


def _rule(areas, *modes) -> LocationRule:
    return LocationRule(areas=list(areas), work_modes=list(modes))


def _urls(profile) -> list[str]:
    """Fetch the three-posting page and return the matched URLs in order."""
    result = an.fetch_postings([profile], now=NOW)
    return [p.url.rsplit("/", 1)[1] for p in result.postings]


@pytest.fixture()
def board(mock_http):
    """One page holding a remote posting and non-remote Karlsruhe and Berlin postings."""
    mock_http(
        lambda r: _page(
            [
                _job(title="Platform Engineer R", remote=True, location="Paris", url="https://www.arbeitnow.com/view/remote"),
                _job(title="Platform Engineer K", remote=False, location="Karlsruhe", url="https://www.arbeitnow.com/view/karlsruhe"),
                _job(title="Platform Engineer B", remote=False, location="Berlin", url="https://www.arbeitnow.com/view/berlin"),
            ]
        )
    )


def test_no_rules_passes_every_posting(board):
    assert _urls(_profile()) == ["remote", "karlsruhe", "berlin"]


def test_remote_posting_needs_a_rule_allowing_remote(board):
    assert _urls(_profile(location_rules=[_rule([], REMOTE)])) == ["remote"]
    assert _urls(_profile(location_rules=[_rule([], HYBRID, ON_SITE)])) == ["karlsruhe", "berlin"]


def test_two_rule_profile_matches_non_remote_by_area(board):
    profile = _profile(
        location_rules=[_rule(["Germany"], REMOTE), _rule(["Karlsruhe"], REMOTE, HYBRID, ON_SITE)]
    )
    assert _urls(profile) == ["remote", "karlsruhe"]


def test_empty_area_hybrid_rule_passes_any_non_remote_posting(board):
    assert _urls(_profile(location_rules=[_rule([], HYBRID)])) == ["karlsruhe", "berlin"]


def test_area_match_is_casefolded_substring(board):
    assert _urls(_profile(location_rules=[_rule(["berl"], ON_SITE)])) == ["berlin"]


def test_rejected_role_types_drop_matching_titles(mock_http):
    mock_http(lambda r: _page([_job(title="Platform Engineer Intern")]))
    result = an.fetch_postings([_profile(rejected_role_types=["intern"])], now=NOW)
    assert result.postings == []


def _shared(rules=(), rejected=()) -> SharedCriteria:
    return SharedCriteria(location_rules=tuple(rules), rejected_role_types=tuple(rejected))


def _shared_urls(profile, shared) -> list[str]:
    """Fetch with shared criteria and return the matched URLs in order."""
    result = an.fetch_postings([profile], now=NOW, shared=shared)
    return [p.url.rsplit("/", 1)[1] for p in result.postings]


def test_shared_rules_filter_profiles_with_empty_own_rules(board):
    shared = _shared([_rule([], REMOTE), _rule(["Karlsruhe"], HYBRID, ON_SITE)])
    assert _shared_urls(_profile(), shared) == ["remote", "karlsruhe"]


def test_shared_rules_win_over_profile_rules(board):
    profile = _profile(location_rules=[_rule([], REMOTE)])
    assert _shared_urls(profile, _shared([_rule(["Berlin"], ON_SITE)])) == ["berlin"]


def test_empty_shared_rules_ignore_profile_rules(board):
    profile = _profile(location_rules=[_rule([], REMOTE)])
    assert _shared_urls(profile, _shared()) == ["remote", "karlsruhe", "berlin"]


def test_shared_rejected_role_types_drop_matching_titles(mock_http):
    mock_http(lambda r: _page([_job(title="Platform Engineer Intern")]))
    assert _shared_urls(_profile(), _shared(rejected=["intern"])) == []


def test_shared_rejected_role_types_win_over_profile_values(mock_http):
    mock_http(lambda r: _page([_job(title="Platform Engineer Intern", url="https://www.arbeitnow.com/view/i")]))
    profile = _profile(rejected_role_types=["intern"])
    assert _shared_urls(profile, _shared(rejected=["director"])) == ["i"]


def test_age_filter_uses_unix_seconds(mock_http):
    stale = _job(title="Platform Engineer Old", created_at=NOW_TS - 100 * 86400, url="https://www.arbeitnow.com/view/old")
    fresh = _job(title="Platform Engineer New", created_at=NOW_TS - 3600, url="https://www.arbeitnow.com/view/new")
    mock_http(lambda r: _page([stale, fresh]))
    result = an.fetch_postings([_profile()], max_posting_age_days=30, now=NOW)
    assert [p.url for p in result.postings] == ["https://www.arbeitnow.com/view/new"]


def test_homepage_url_is_dropped(mock_http):
    mock_http(
        lambda r: _page(
            [
                _job(title="Platform Engineer Root", url="https://www.preiswecker.com/"),
                _job(title="Platform Engineer Bare", url="https://www.preiswecker.com"),
            ]
        )
    )
    result = an.fetch_postings([_profile()], now=NOW)
    assert result.postings == []


def test_pagination_stops_on_missing_next(mock_http):
    calls = []

    def handler(request):
        page = request.url.params.get("page")
        calls.append(page)
        return _page([_job(title=f"Platform Engineer {page}", url=f"https://www.arbeitnow.com/view/{page}")], next_url=None)

    mock_http(handler)
    result = an.fetch_postings([_profile()], now=NOW)
    assert calls == ["1"]
    assert len(result.postings) == 1


def test_pagination_stops_on_empty_data(mock_http):
    calls = []

    def handler(request):
        page = request.url.params.get("page")
        calls.append(page)
        if page == "1":
            return _page(
                [_job(title="Platform Engineer 1", url="https://www.arbeitnow.com/view/1")],
                next_url="https://www.arbeitnow.com/api/job-board-api?page=2",
            )
        return _page([], next_url="https://www.arbeitnow.com/api/job-board-api?page=3")

    mock_http(handler)
    result = an.fetch_postings([_profile()], now=NOW)
    assert calls == ["1", "2"]
    assert len(result.postings) == 1


def test_http_500_returns_error_without_raising(mock_http):
    mock_http(lambda r: httpx.Response(500, text="boom"))
    result = an.fetch_postings([_profile()], now=NOW)
    assert result.postings == []
    assert "Arbeitnow" in result.error


def test_deadline_already_passed_makes_no_request(mock_http):
    calls = []
    mock_http(lambda r: calls.append(1) or _page([]))
    result = an.fetch_postings([_profile()], now=NOW, deadline=time.monotonic() - 1)
    assert calls == []
    assert result.postings == []
