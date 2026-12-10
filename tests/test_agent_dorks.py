"""Dork-query composer: query shape, source resolution, filtering, caps."""

from datetime import date
from urllib.parse import parse_qs, unquote_plus, urlparse

import pytest

from truthcv.domain.agentconfig import boards as boards_module
from truthcv.domain.agentconfig import dorks
from truthcv.domain.agentconfig.store import JobBoard, JobProfile
from truthcv.domain.agentconfig.workmode import HYBRID, ON_SITE, REMOTE, LocationRule, SharedCriteria

NO_SHARED = SharedCriteria()


def _anywhere_rule(*areas):
    """A rule admitting every work mode in the given areas."""
    return LocationRule(list(areas), [REMOTE, HYBRID, ON_SITE])


def _shared(*rules, rejected=()):
    return SharedCriteria(location_rules=tuple(rules), rejected_role_types=tuple(rejected))


TWO_RULES = (LocationRule(["Germany"], [REMOTE]), LocationRule(["Karlsruhe"], [REMOTE, HYBRID, ON_SITE]))


def test_every_keyword_is_quoted():
    p = JobProfile(name="p", enabled=True, title_keywords=["platform engineer", "SRE"])
    (q,) = [e["query"] for e in dorks.compose_queries([p], None, ["ashby"], shared=NO_SHARED)]
    assert '("platform engineer" | "SRE")' in q


def test_multiple_keywords_become_one_grouped_query_and_locations_an_or_group():
    p = JobProfile(
        name="p",
        enabled=True,
        keywords=["backend", "platform"],
    )
    shared = _shared(_anywhere_rule("Berlin", "Remote"))
    qs = [e["query"] for e in dorks.compose_queries([p], "none", ["ashby"], shared=shared)]
    assert qs == ['site:jobs.ashbyhq.com ("Berlin" | "Remote") ("backend" | "platform")']


def test_preferred_source_containing_dot_used_verbatim():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    sources = ["ashby", "greenhouse", "lever", "workday", "custom.example.com"]
    entries = dorks.compose_queries([p], None, sources, shared=NO_SHARED)
    # 4 defaults + the custom domain.
    assert len(entries) == 5
    custom = next(e for e in entries if e["source"] == "custom.example.com")
    assert custom["query"].startswith("site:custom.example.com")


def test_known_source_name_maps_to_domain():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    # "greenhouse" repeated alongside the other defaults is not duplicated.
    sources = ["ashby", "greenhouse", "lever", "workday", "greenhouse"]
    entries = dorks.compose_queries([p], None, sources, shared=NO_SHARED)
    assert len(entries) == 4
    assert "job-boards.greenhouse.io" in {e["source"] for e in entries}


def test_unknown_non_domain_source_is_skipped():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    sources = ["ashby", "greenhouse", "lever", "workday", "totallymadeup"]
    entries = dorks.compose_queries([p], None, sources, shared=NO_SHARED)
    assert len(entries) == 4
    assert {e["source"] for e in entries} == set(dorks.DEFAULT_BOARD_DOMAINS)


def test_none_sources_yields_four_defaults():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    entries = dorks.compose_queries([p], None, None, shared=NO_SHARED)
    assert len(entries) == len(dorks.DEFAULT_BOARD_DOMAINS) == 4
    sources = {e["source"] for e in entries}
    assert sources == set(dorks.DEFAULT_BOARD_DOMAINS)


def test_empty_list_sources_yields_no_queries():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    assert dorks.compose_queries([p], None, [], shared=NO_SHARED) == []


def test_defaults_present_even_when_operator_configured_boards():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    sources_in = ["ashby", "greenhouse", "lever", "workday", "linkedin"]
    entries = dorks.compose_queries([p], None, sources_in, shared=NO_SHARED)
    sources = {e["source"] for e in entries}
    assert sources.issuperset(set(dorks.DEFAULT_BOARD_DOMAINS))
    assert "linkedin.com" in sources


def test_configuring_a_default_board_explicitly_does_not_duplicate_it():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    entries = dorks.compose_queries([p], None, ["ashby"], shared=NO_SHARED)
    ashby_entries = [e for e in entries if e["source"] == "jobs.ashbyhq.com"]
    assert len(ashby_entries) == 1


def test_rejected_role_types_render_as_negatives_before_after_operator():
    p = JobProfile(
        name="p",
        enabled=True,
        title_keywords=["A", "B"],
    )
    shared = _shared(rejected=["contract", "unpaid internship"])
    qs = [e["query"] for e in dorks.compose_queries([p], "w", ["ashby"], today=TODAY, shared=shared)]
    assert qs == [
        'site:jobs.ashbyhq.com ("A" | "B") -"contract" -"unpaid internship" after:2026-03-03',
    ]


def test_blank_rejected_role_types_are_ignored():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    shared = _shared(rejected=["", "  ", " contract "])
    q = dorks.compose_queries([p], "none", ["ashby"], shared=shared)[0]["query"]
    assert q == 'site:jobs.ashbyhq.com "backend" -"contract"'


def test_embedded_quotes_in_rejected_role_types_are_stripped():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    shared = _shared(rejected=['contract" OR "intern'])
    q = dorks.compose_queries([p], "none", ["ashby"], shared=shared)[0]["query"]
    assert q == 'site:jobs.ashbyhq.com "backend" -"contract OR intern"'


def test_partial_budget_keeps_leading_negatives_and_drops_trailing():
    p = JobProfile(
        name="p",
        enabled=True,
        keywords=["Backend"],
    )
    shared = _shared(
        _anywhere_rule(*[f"City{i}" for i in range(13)]), rejected=["a", "b", "c", "x y", "d"]
    )
    q = dorks.compose_profile_queries(p, "w", ["ashby"], today=TODAY, shared=shared)[0]["query"]
    assert q.endswith(' "Backend" -"a" -"b" -"c" after:2026-03-03')
    assert dorks._word_count(q) == 31


def test_six_titles_group_into_one_query_per_domain_with_leftover_negatives():
    titles = [f"Title{i} Engineer" for i in range(6)]
    p = JobProfile(
        name="p",
        enabled=True,
        title_keywords=titles,
    )
    shared = _shared(
        LocationRule(["Germany", "Karlsruhe"], [REMOTE]), rejected=["contract", "unpaid internship"]
    )
    entries = dorks.compose_profile_queries(p, None, None, today=TODAY, shared=shared)
    assert len(entries) == len(dorks.DEFAULT_BOARD_DOMAINS)
    for e in entries:
        assert all(f'"{t}"' in e["query"] for t in titles)
        assert " | " in e["query"]
        assert '-"contract"' in e["query"]
        assert dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS


def test_remote_only_rule_adds_or_group_to_query_and_url():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    entry = dorks.compose_queries([p], "none", ["ashby"], shared=_shared(LocationRule([], [REMOTE])))[0]
    expected_query = 'site:jobs.ashbyhq.com ("remote" | "fully remote" | "work from home") "backend"'
    assert entry["query"] == expected_query
    assert unquote_plus(entry["url"].split("q=")[1]) == expected_query


def test_hybrid_rule_adds_remote_or_hybrid_group():
    rule = LocationRule([], [REMOTE, HYBRID])
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    q = dorks.compose_queries([p], "none", ["ashby"], shared=_shared(rule))[0]["query"]
    assert q == 'site:jobs.ashbyhq.com ("remote" | "hybrid") "backend"'


def test_on_site_rule_leaves_query_unchanged():
    rule = LocationRule([], [REMOTE, HYBRID, ON_SITE])
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    q = dorks.compose_queries([p], "none", ["ashby"], shared=_shared(rule))[0]["query"]
    assert q == 'site:jobs.ashbyhq.com "backend"'


def test_no_rules_leaves_query_unchanged():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    q = dorks.compose_queries([p], "none", ["ashby"], shared=NO_SHARED)[0]["query"]
    assert q == 'site:jobs.ashbyhq.com "backend"'


def _two_rule_profile(**extra):
    return JobProfile(name="p", enabled=True, keywords=["backend"], **extra)


def test_each_rule_composes_its_own_query_with_its_own_groups():
    entries = dorks.compose_profile_queries(
        _two_rule_profile(), "none", ["ashby"], shared=_shared(*TWO_RULES)
    )
    qs = [e["query"] for e in entries]
    assert qs == [
        'site:jobs.ashbyhq.com "Germany" ("remote" | "fully remote" | "work from home") "backend"',
        'site:jobs.ashbyhq.com "Karlsruhe" "backend"',
    ]


def test_identical_queries_from_two_rules_are_emitted_once():
    rules = [LocationRule(["Berlin"], [REMOTE, HYBRID]), LocationRule(["Berlin"], [REMOTE, HYBRID])]
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    assert len(dorks.compose_profile_queries(p, "none", ["ashby"], shared=_shared(*rules))) == 1


def test_every_rule_query_fits_the_word_budget():
    p = _two_rule_profile(title_keywords=[f"Title{i} Senior Engineer" for i in range(12)])
    entries = dorks.compose_profile_queries(
        p, "w", None, today=TODAY, shared=_shared(*TWO_RULES)
    )
    assert entries
    assert all(dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS for e in entries)


def test_disabled_profile_produces_nothing():
    p = JobProfile(name="p", enabled=False, keywords=["backend"])
    assert dorks.compose_queries([p], shared=NO_SHARED) == []


def test_empty_keywords_produces_nothing():
    p = JobProfile(name="p", enabled=True, keywords=[])
    assert dorks.compose_queries([p], shared=NO_SHARED) == []


def test_url_is_percent_encoded_and_carries_recency_in_query():
    p = JobProfile(name="p", enabled=True, keywords=["platform engineer"])
    entry = dorks.compose_queries([p], "d", ["ashby"], today=TODAY, shared=NO_SHARED)[0]
    assert "%22platform+engineer%22" in entry["url"] or "%22platform%20engineer%22" in entry["url"]
    assert "tbs=" not in entry["url"]
    assert entry["query"].endswith(" after:2026-03-09")
    assert unquote_plus(entry["url"].split("q=")[1]) == entry["query"]
    assert parse_qs(urlparse(entry["url"]).query) == {"q": [entry["query"]]}


def test_all_queries_are_returned_uncapped():
    profiles = [
        JobProfile(name=f"p{i}", enabled=True, keywords=[f"backend{i}"])
        for i in range(10)
    ]
    entries = dorks.compose_queries(profiles, shared=NO_SHARED)
    assert len(entries) == 40  # 10 profiles * 4 default sources


def test_budget_is_shared_round_robin_so_no_profile_is_starved():
    """Queries interleave round-robin, so the first round covers every profile."""
    boards = ["ashby", "greenhouse", "lever", "linkedin", "wellfound", "indeed"]
    profiles = [
        JobProfile(name=f"p{i}", enabled=True, keywords=[f"backend{i}"])
        for i in range(6)
    ]
    entries = dorks.compose_queries(profiles, None, boards, shared=NO_SHARED)

    expected = sum(len(dorks.compose_profile_queries(p, None, boards, shared=NO_SHARED)) for p in profiles)
    assert len(entries) == expected
    assert {e["profile"] for e in entries[:6]} == {p.name for p in profiles}


def test_disabled_and_keywordless_profiles_are_excluded_before_sharing_the_budget():
    p1 = JobProfile(name="active", enabled=True, keywords=["backend"])
    p2 = JobProfile(name="disabled", enabled=False, keywords=["backend"])
    p3 = JobProfile(name="no-keywords", enabled=True, keywords=[])
    entries = dorks.compose_queries([p1, p2, p3], None, ["ashby"], shared=NO_SHARED)
    assert {e["profile"] for e in entries} == {"active"}


# ---------------------------------------------------------------------------
# Posting freshness window
# ---------------------------------------------------------------------------

TODAY = date(2026, 3, 10)


def _entry(recency):
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    return dorks.compose_queries([p], recency, ["ashby"], today=TODAY, shared=NO_SHARED)[0]


def test_unset_recency_defaults_to_the_past_week():
    assert _entry(None)["query"].endswith(" after:2026-03-03")
    assert "after:2026-03-09" not in _entry(None)["query"]


def test_none_recency_adds_no_operator():
    entry = _entry("none")
    assert "after:" not in entry["query"]
    assert "after" not in entry["url"]


@pytest.mark.parametrize(
    "letter,expected",
    [("d", "2026-03-09"), ("w", "2026-03-03"), ("m", "2026-02-08"), ("y", "2025-03-10")],
)
def test_each_recency_letter_renders_its_after_date(letter, expected):
    entry = _entry(letter)
    assert entry["query"].endswith(f" after:{expected}")
    assert "tbs=" not in entry["url"]


@pytest.mark.parametrize("value", ["bogus", "h"])
def test_invalid_or_legacy_recency_falls_back_to_default(value):
    assert _entry(value)["query"].endswith(" after:2026-03-03")


def test_recency_operator_values():
    assert dorks.recency_operator("d", TODAY) == "after:2026-03-09"
    assert dorks.recency_operator("none", TODAY) == ""
    assert dorks.recency_operator("y", TODAY) == "after:2025-03-10"
    assert dorks.recency_operator(None, TODAY) == "after:2026-03-03"
    assert dorks.recency_operator("x", TODAY) == "after:2026-03-03"
    assert dorks.recency_operator("h", TODAY) == "after:2026-03-03"
    assert dorks.recency_operator("d", TODAY) == "after:2026-03-09"


def test_recency_operator_defaults_to_utc_today(monkeypatch):
    from datetime import datetime, timezone

    seen_tz = []

    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            seen_tz.append(tz)
            return datetime(2026, 3, 10, 23, 30, tzinfo=timezone.utc)

    monkeypatch.setattr(dorks, "datetime", FrozenDatetime)
    assert dorks.recency_operator("w") == "after:2026-03-03"
    assert seen_tz == [timezone.utc]


def test_recency_applies_to_every_composed_query_not_just_the_first():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    entries = dorks.compose_queries([p], "w", today=TODAY, shared=NO_SHARED)
    assert len(entries) == len(dorks.DEFAULT_BOARD_DOMAINS)
    assert all(e["query"].endswith(" after:2026-03-03") for e in entries)
    assert all("tbs=" not in e["url"] for e in entries)
    assert all(unquote_plus(e["url"].split("q=")[1]) == e["query"] for e in entries)


def test_duplicate_urls_merge_profiles_into_a_profiles_list():
    p1 = JobProfile(name="a", enabled=True, keywords=["backend"])
    p2 = JobProfile(name="b", enabled=True, keywords=["backend"])
    entries = dorks.compose_queries([p1, p2], "d", ["ashby"], shared=NO_SHARED)
    assert len(entries) == 1
    assert entries[0]["profile"] == "a"
    assert entries[0]["profiles"] == ["a", "b"]


def test_window_is_carried_in_the_query_text():
    """Recency is an after: operator in the query text, so WebSearch honours it."""
    assert _entry("w")["query"] == 'site:jobs.ashbyhq.com "backend" after:2026-03-03'
    assert _entry("none")["query"] == 'site:jobs.ashbyhq.com "backend"'


# ---------------------------------------------------------------------------
# Board mode: direct boards are excluded from dorks, resolve_domain normalises
# hosts, compose_direct_boards composes their on-site search payload.
# ---------------------------------------------------------------------------


def test_direct_mode_board_emits_no_dork():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    defaults = [JobBoard(source=s, mode="dork") for s in ["ashby", "greenhouse", "lever", "workday"]]
    direct_board = JobBoard(source="custom.example.com", mode="direct")
    entries = dorks.compose_queries([p], None, defaults + [direct_board], shared=NO_SHARED)
    # Only the four always-searched defaults; no entry for the direct board.
    assert len(entries) == 4
    assert "custom.example.com" not in {e["source"] for e in entries}


def test_disabled_default_board_emits_no_dork():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    boards = [
        JobBoard(source="ashby", mode="dork", enabled=False),
        JobBoard(source="greenhouse", mode="dork"),
        JobBoard(source="lever", mode="dork"),
        JobBoard(source="workday", mode="dork"),
    ]
    entries = dorks.compose_queries([p], None, boards, shared=NO_SHARED)
    assert len(entries) == 3
    assert "jobs.ashbyhq.com" not in {e["source"] for e in entries}


def test_dork_mode_board_still_emits_a_dork():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    dork_board = JobBoard(source="custom.example.com", mode="dork")
    entries = dorks.compose_queries([p], None, [dork_board], shared=NO_SHARED)
    assert "custom.example.com" in {e["source"] for e in entries}


def test_resolve_domain_normalises_scheme_path_query_and_www():
    assert boards_module.resolve_domain("https://www.wearedevelopers.com/jobs?country=DE") == (
        "wearedevelopers.com"
    )
    assert boards_module.resolve_domain("http://boards.example.io/careers/") == "boards.example.io"
    assert boards_module.resolve_domain("careers.acme.com") == "careers.acme.com"


def test_resolve_domain_of_unparseable_source_is_none():
    assert boards_module.resolve_domain("not-a-domain") is None


def test_two_sources_normalising_to_the_same_host_dedupe_to_one_query():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    a = JobBoard(source="https://www.custom-board.io/jobs", mode="dork")
    b = JobBoard(source="custom-board.io", mode="dork")
    entries = dorks.compose_queries([p], None, [a, b], shared=NO_SHARED)
    matching = [e for e in entries if e["source"] == "custom-board.io"]
    assert len(matching) == 1


def test_compose_direct_boards_shape():
    p1 = JobProfile(
        name="active",
        enabled=True,
        keywords=["backend"],
    )
    p2 = JobProfile(name="disabled", enabled=False, keywords=["frontend"])
    p3 = JobProfile(name="no-keywords", enabled=True, keywords=[])
    direct_board = JobBoard(
        source="https://boards.acme.io/careers",
        signin_url="https://boards.acme.io/login",
        mode="direct",
        search_url="https://boards.acme.io/search?q={keywords}",
    )
    dork_board = JobBoard(source="ashby", mode="dork")

    direct_board.posting_url_pattern = "https://boards.acme.io/jobs/*"

    shared = _shared(LocationRule(["Berlin"], [REMOTE]), rejected=["contract"])
    entries = dorks.compose_direct_boards([p1, p2, p3], [direct_board, dork_board], shared)

    assert len(entries) == 1
    entry = entries[0]
    # The URL is verbatim, never normalised to a bare host.
    assert entry["url"] == "https://boards.acme.io/careers"
    assert entry["signin_url"] == "https://boards.acme.io/login"
    assert entry["search_url"] == "https://boards.acme.io/search?q={keywords}"
    assert entry["posting_url_pattern"] == "https://boards.acme.io/jobs/*"
    assert entry["profiles"] == [
        {
            "profile": "active",
            "keywords": ["backend"],
            "title_keywords": ["backend"],
            "locations": ["Berlin"],
            "rejected_role_types": ["contract"],
            "location_rules": [{"areas": ["Berlin"], "work_modes": ["remote"]}],
        }
    ]


def test_compose_direct_boards_title_only_profile_included():
    p = JobProfile(name="titles", enabled=True, keywords=[], title_keywords=["Staff Engineer"])
    board = JobBoard(source="https://boards.acme.io/careers", mode="direct")

    entries = dorks.compose_direct_boards([p], [board], NO_SHARED)

    assert len(entries) == 1
    assert len(entries[0]["profiles"]) == 1
    assert entries[0]["profiles"][0]["profile"] == "titles"
    assert entries[0]["profiles"][0]["keywords"] == []
    assert entries[0]["profiles"][0]["title_keywords"] == ["Staff Engineer"]


def test_compose_direct_boards_unions_locations_and_carries_every_rule():
    direct_board = JobBoard(source="https://boards.acme.io/careers", mode="direct")
    (entry,) = dorks.compose_direct_boards(
        [_two_rule_profile()], [direct_board], _shared(*TWO_RULES)
    )
    profile = entry["profiles"][0]
    assert profile["locations"] == ["Germany", "Karlsruhe"]
    assert profile["location_rules"] == [
        {"areas": ["Germany"], "work_modes": ["remote"]},
        {"areas": ["Karlsruhe"], "work_modes": ["remote", "hybrid", "on_site"]},
    ]
    assert "remote_model" not in profile


def _shared_two_rules():
    return _shared(*TWO_RULES, rejected=("contract", "internship"))


def test_shared_criteria_drive_per_profile_per_rule_queries_with_shared_negatives():
    profiles = [
        JobProfile(name="a", enabled=True, keywords=["backend"]),
        JobProfile(name="b", enabled=True, keywords=["frontend"]),
    ]
    entries = dorks.compose_queries(profiles, "none", ["ashby"], shared=_shared_two_rules())
    assert [(e["profile"], e["query"]) for e in entries] == [
        ("a", 'site:jobs.ashbyhq.com "Germany" ("remote" | "fully remote" | "work from home") "backend" -"contract" -"internship"'),
        ("b", 'site:jobs.ashbyhq.com "Germany" ("remote" | "fully remote" | "work from home") "frontend" -"contract" -"internship"'),
        ("a", 'site:jobs.ashbyhq.com "Karlsruhe" "backend" -"contract" -"internship"'),
        ("b", 'site:jobs.ashbyhq.com "Karlsruhe" "frontend" -"contract" -"internship"'),
    ]


def test_direct_boards_carry_shared_values_for_every_profile():
    profiles = [
        JobProfile(name="a", enabled=True, keywords=["backend"]),
        JobProfile(name="b", enabled=True, keywords=["frontend"]),
    ]
    board = JobBoard(source="https://boards.acme.io/careers", mode="direct")
    (entry,) = dorks.compose_direct_boards(profiles, [board], _shared_two_rules())
    assert [p["profile"] for p in entry["profiles"]] == ["a", "b"]
    for profile in entry["profiles"]:
        assert profile["locations"] == ["Germany", "Karlsruhe"]
        assert profile["location_rules"] == [
            {"areas": ["Germany"], "work_modes": ["remote"]},
            {"areas": ["Karlsruhe"], "work_modes": ["remote", "hybrid", "on_site"]},
        ]
        assert profile["rejected_role_types"] == ["contract", "internship"]


def test_compose_direct_boards_empty_when_no_direct_boards():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    assert dorks.compose_direct_boards([p], [JobBoard(source="ashby", mode="dork")], NO_SHARED) == []
    assert dorks.compose_direct_boards([p], None, NO_SHARED) == []


# ---------------------------------------------------------------------------
# Google's ~32-word query limit: titles drive the dork, '|'-grouped per chunk.
# ---------------------------------------------------------------------------


def _big_profile(prefix="Skill"):
    keywords = [f"{prefix}{i} Engineer" for i in range(80)]
    return JobProfile(
        name="big",
        enabled=True,
        keywords=keywords,
    )


def _big_shared(rejected=("contract", "unpaid internship", "internship", "temporary")):
    return _shared(LocationRule(["Berlin", "Remote"], [REMOTE]), rejected=rejected)


def test_every_composed_query_fits_googles_word_limit():
    p = _big_profile()
    entries = dorks.compose_profile_queries(p, None, ["ashby"], shared=_big_shared())
    assert entries
    assert all(dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS for e in entries)


def test_location_and_remote_groups_present_in_every_query():
    p = _big_profile()
    entries = dorks.compose_profile_queries(p, None, ["ashby"], shared=_big_shared())
    assert all('("Berlin" | "Remote")' in e["query"] for e in entries)
    assert all('"fully remote"' in e["query"] for e in entries)


def test_title_keywords_overrides_keywords():
    p = JobProfile(name="p", enabled=True, keywords=["Python"], title_keywords=["Data Engineer"])
    q = dorks.compose_queries([p], None, ["ashby"], shared=NO_SHARED)[0]["query"]
    assert "Data Engineer" in q
    assert "Python" not in q


def test_fallback_detects_titles_among_keywords_not_bare_skills():
    p = JobProfile(name="p", enabled=True, keywords=["Python", "Data Engineer"])
    q = dorks.compose_queries([p], None, ["ashby"], shared=NO_SHARED)[0]["query"]
    assert "Data Engineer" in q
    assert "Python" not in q


def test_fallback_to_raw_keywords_when_nothing_matches_title_nouns():
    p = JobProfile(name="p", enabled=True, keywords=["Python", "SQL"])
    qs = [e["query"] for e in dorks.compose_queries([p], "none", ["ashby"], shared=NO_SHARED)]
    assert qs == ['site:jobs.ashbyhq.com ("Python" | "SQL")']


def _long_title(prefix):
    return " ".join(f"{prefix}{i}" for i in range(16))


def test_queries_ordered_chunk_major_across_domains():
    a, b = _long_title("a"), _long_title("b")
    p = JobProfile(name="p", enabled=True, title_keywords=[a, b])
    entries = dorks.compose_profile_queries(p, "none", ["ashby", "greenhouse"], shared=NO_SHARED)
    assert [e["source"] for e in entries] == [
        "jobs.ashbyhq.com",
        "job-boards.greenhouse.io",
        "jobs.ashbyhq.com",
        "job-boards.greenhouse.io",
    ]
    assert [(f'"{a}"' in e["query"], f'"{b}"' in e["query"]) for e in entries] == [
        (True, False),
        (True, False),
        (False, True),
        (False, True),
    ]


def test_overflowing_titles_split_into_chunks_each_title_once_within_limit():
    titles = [f"Role{i} Engineer" for i in range(40)]
    p = JobProfile(name="p", enabled=True, title_keywords=titles)
    shared = _shared(_anywhere_rule("Berlin"))
    entries = dorks.compose_profile_queries(p, "w", ["ashby"], today=TODAY, shared=shared)
    assert len(entries) > 1
    assert all(dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS for e in entries)
    for t in titles:
        assert sum(f'"{t}"' in e["query"] for e in entries) == 1


def test_negatives_added_when_room_remains_and_dropped_when_chunk_fills_budget():
    roomy = JobProfile(name="p", enabled=True, title_keywords=["A", "B"])
    shared = _shared(rejected=["contract"])
    q = dorks.compose_profile_queries(roomy, "none", ["ashby"], shared=shared)[0]["query"]
    assert q == 'site:jobs.ashbyhq.com ("A" | "B") -"contract"'
    full_title = " ".join(f"w{i}" for i in range(dorks.MAX_QUERY_WORDS - 1))
    full = JobProfile(name="p", enabled=True, title_keywords=[full_title])
    q = dorks.compose_profile_queries(full, "none", ["ashby"], shared=shared)[0]["query"]
    assert dorks._word_count(q) == dorks.MAX_QUERY_WORDS
    assert '-"contract"' not in q


def test_oversized_single_title_gets_own_chunk_and_none_dropped():
    assert dorks._chunk_titles(["a b c", "d"], 2) == [["a b c"], ["d"]]
    assert dorks._chunk_titles(["a", "b", "c"], 3) == [["a", "b"], ["c"]]


def test_no_composed_query_contains_uppercase_or():
    p = _big_profile()
    shared = _big_shared(rejected=["contract", "intern"])
    entries = dorks.compose_profile_queries(p, None, None, today=TODAY, shared=shared)
    assert entries
    assert all(" OR " not in e["query"] for e in entries)


def _edge_shared(**kw):
    locations = [f"City{i}" for i in range(13)] + ["New City"]
    return _shared(_anywhere_rule(*locations), **kw)


def test_query_exactly_at_budget_with_after_token_stays_within_limit():
    p = JobProfile(name="p", enabled=True, keywords=["Backend Engineer"])
    entries = dorks.compose_profile_queries(p, "w", ["ashby"], today=TODAY, shared=_edge_shared())
    assert len(entries) == 1
    assert entries[0]["query"].endswith(" after:2026-03-03")
    assert dorks._word_count(entries[0]["query"]) == dorks.MAX_QUERY_WORDS


def test_no_room_drops_all_negatives_and_budget_holds():
    p = JobProfile(
        name="p",
        enabled=True,
        keywords=["Backend Engineer"],
        # 13 one-word + 1 two-word location -> 28-word OR-group; with site:,
        # the after: token and the 2-word title that is exactly
        # MAX_QUERY_WORDS, leaving no room for any negative.
    )
    shared = _edge_shared(rejected=["contract", "unpaid internship", "temporary work"])
    entries = dorks.compose_profile_queries(p, None, ["ashby"], today=TODAY, shared=shared)
    assert all(dorks._word_count(e["query"]) == dorks.MAX_QUERY_WORDS for e in entries)
    assert all(dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS for e in entries)
    assert all('-"' not in e["query"] for e in entries)


def test_linkedin_qualifier_dropped_when_fixed_terms_exhaust_budget():
    p = JobProfile(name="p", enabled=True, keywords=["Backend Engineer"])
    entries = dorks.compose_profile_queries(p, "w", ["linkedin"], today=TODAY, shared=_edge_shared())
    assert entries
    for e in entries:
        assert dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS
        assert e["query"].startswith("site:linkedin.com ")
        assert "inurl:jobs/view" not in e["query"]


def test_padded_titles_are_stripped_so_budget_holds():
    p = JobProfile(
        name="p",
        enabled=True,
        keywords=["x"],
        title_keywords=[" Backend Engineer ", "  "],
    )
    entries = dorks.compose_profile_queries(p, None, ["ashby"], today=TODAY, shared=_edge_shared())
    assert entries
    assert all(dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS for e in entries)
    assert all('"Backend Engineer"' in e["query"] for e in entries)


def test_embedded_quotes_in_titles_and_locations_are_stripped_and_wrapped_once():
    p = JobProfile(name="p", enabled=True, title_keywords=['Senior "Lead" Dev'])
    shared = _shared(_anywhere_rule('"Ber"lin"'))
    q = dorks.compose_profile_queries(p, "none", ["ashby"], shared=shared)[0]["query"]
    assert q == 'site:jobs.ashbyhq.com "Berlin" "Senior Lead Dev"'


def test_quote_only_titles_and_locations_are_dropped():
    p = JobProfile(name="p", enabled=True, title_keywords=['"', "Dev"])
    shared = _shared(_anywhere_rule('"', ' " '))
    q = dorks.compose_profile_queries(p, "none", ["ashby"], shared=shared)[0]["query"]
    assert q == 'site:jobs.ashbyhq.com "Dev"'
    only = JobProfile(name="p", enabled=True, title_keywords=[' " '])
    assert dorks.compose_profile_queries(only, "none", ["ashby"], shared=NO_SHARED) == []


def test_direct_boards_title_keywords_pass_through_raw():
    p = JobProfile(name="p", enabled=True, title_keywords=['Senior "Lead" Dev'])
    board = JobBoard(source="https://boards.acme.io/careers", mode="direct")
    entries = dorks.compose_direct_boards([p], [board], NO_SHARED)
    assert entries[0]["profiles"][0]["title_keywords"] == ['Senior "Lead" Dev']


def test_linkedin_query_uses_inurl_qualifier_not_path_site():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    entries = dorks.compose_queries([p], None, ["linkedin"], shared=NO_SHARED)
    (li,) = [e for e in entries if e["source"] == "linkedin.com"]
    assert li["query"].startswith("site:linkedin.com inurl:jobs/view ")
    assert not any("site:linkedin.com/jobs" in e["query"] for e in entries)


def test_linkedin_many_titles_stay_within_word_budget():
    p = JobProfile(
        name="p",
        enabled=True,
        title_keywords=[f"Senior Staff Engineer {i}" for i in range(30)],
    )
    shared = _shared(_anywhere_rule("Berlin", "Remote"), rejected=["contract", "internship"])
    entries = dorks.compose_profile_queries(p, "w", ["linkedin", "ashby"], today=TODAY, shared=shared)
    li = [e for e in entries if e["source"] == "linkedin.com"]
    assert len(li) > 1
    assert all(dorks._word_count(e["query"]) <= dorks.MAX_QUERY_WORDS for e in entries)


def test_custom_linkedin_url_gets_qualifier_and_dedupes_with_catalog():
    p = JobProfile(name="p", enabled=True, keywords=["backend"])
    boards = [JobBoard(source="linkedin"), JobBoard(source="https://www.linkedin.com/jobs/search")]
    entries = dorks.compose_profile_queries(p, "none", boards, shared=NO_SHARED)
    assert len(entries) == 1
    assert entries[0]["query"].startswith("site:linkedin.com inurl:jobs/view ")


def test_linkedin_catalog_key_resolves_to_bare_host():
    assert boards_module.resolve_domain("linkedin") == "linkedin.com"


def test_all_chunked_queries_returned_and_interleaved():
    profiles = [_big_profile(f"S{i}x") for i in range(3)]
    for i, p in enumerate(profiles):
        p.name = f"big{i}"
    entries = dorks.compose_queries(profiles, None, ["ashby"], shared=NO_SHARED)
    expected = sum(len(dorks.compose_profile_queries(p, None, ["ashby"], shared=NO_SHARED)) for p in profiles)
    assert len(entries) == expected
    assert [e["profile"] for e in entries[:3]] == ["big0", "big1", "big2"]


def test_identical_profiles_dedupe_to_first_profile():
    a = JobProfile(name="first", enabled=True, keywords=["backend"])
    b = JobProfile(name="second", enabled=True, keywords=["backend"])
    entries = dorks.compose_queries([a, b], None, ["ashby"], shared=NO_SHARED)
    assert len(entries) == 1
    assert entries[0]["profile"] == "first"


def test_dedupe_preserves_surviving_order():
    a = JobProfile(name="a", enabled=True, keywords=["backend"])
    b = JobProfile(name="b", enabled=True, keywords=["backend"])
    c = JobProfile(name="c", enabled=True, keywords=["frontend"])
    entries = dorks.compose_queries([a, b, c], None, ["ashby", "greenhouse"], shared=NO_SHARED)
    assert [(e["profile"], e["source"]) for e in entries] == [
        ("a", "jobs.ashbyhq.com"),
        ("c", "jobs.ashbyhq.com"),
        ("a", "job-boards.greenhouse.io"),
        ("c", "job-boards.greenhouse.io"),
    ]
