"""/api/agent/config: defaults, merge-on-PUT, validation."""

from __future__ import annotations

from urllib.parse import unquote_plus

import pytest
from fastapi.testclient import TestClient

from truthcv.adapters.http.main import app


@pytest.fixture()
def client(data_dir):
    return TestClient(app)


def _seed_shared(**keys):
    """Apply ``keys`` to the stored config through the service, as the PUT route does."""
    from truthcv.services.agent_config import update_agent_config

    update_agent_config(keys)


def test_get_returns_defaults(client, data_dir):
    r = client.get("/api/agent/config")
    assert r.status_code == 200
    expected = {
        "enabled": True,
        "blockedCompanies": [],
        "runAt": ["09:00", "15:00"],
        "runDays": ["mon", "tue", "wed", "thu", "fri"],
        "runTimezone": "UTC",
        "profiles": [],
        "locationRules": [],
        "acceptedRoleTypes": [],
        "rejectedRoleTypes": [],
        "targetCompanies": [],
        "cooldownDays": None,
        "cooldownDaysSameRole": None,
        "cooldownDaysSameCompany": None,
        "maxApplicationsPerRun": None,
        "maxPostingAgeDays": None,
        "dorkRecency": "w",
        "companyBoards": [],
        "mode": "full",
        "searchQueries": [],
        # Feed postings are opt-in (?include_feed=true) — a plain GET carries the
        # empty shape and never calls out to an API-backed board.
        "feedPostings": [],
        "feedError": "",
        "feedAlreadyScreened": 0,
        "directBoards": [],
    }
    got = r.json()
    job_boards = got.pop("jobBoards")
    assert got == expected
    # The regression this build fixes: with no boards configured, the
    # sign-in list used to render nothing. GET must always return the five
    # defaults (four dork boards plus the Arbeitnow API feed), each
    # searchable.
    assert len(job_boards) == 5
    assert {b["source"] for b in job_boards} == {"ashby", "greenhouse", "lever", "workday", "arbeitnow"}
    assert all(b["isDefault"] for b in job_boards)
    non_api = [b for b in job_boards if b["source"] != "arbeitnow"]
    assert all(b["effectiveSigninUrl"] for b in non_api)
    assert all(b["domain"] for b in non_api)
    arbeitnow = next(b for b in job_boards if b["source"] == "arbeitnow")
    assert arbeitnow["isApi"] is True
    assert arbeitnow["effectiveSigninUrl"] == ""


def test_defaults_present_even_when_operator_configured_boards(client, data_dir):
    r = client.put("/api/agent/config", json={"jobBoards": [{"source": "linkedin"}]})
    assert r.status_code == 200
    sources = [b["source"] for b in r.json()["jobBoards"]]
    assert sources[:4] == ["ashby", "greenhouse", "lever", "workday"]
    assert sources[4] == "arbeitnow"
    assert "linkedin" in sources


def test_configuring_a_default_board_explicitly_does_not_duplicate_it(client, data_dir):
    r = client.put("/api/agent/config", json={"jobBoards": [{"source": "ashby"}]})
    assert r.status_code == 200
    sources = [b["source"] for b in r.json()["jobBoards"]]
    assert sources.count("ashby") == 1


def test_put_resolved_boards_back_does_not_persist_defaults_or_response_only_keys(client, data_dir):
    resolved = client.get("/api/agent/config").json()["jobBoards"]
    r = client.put("/api/agent/config", json={"jobBoards": resolved})
    assert r.status_code == 200

    import json as jsonlib
    from pathlib import Path

    stored = jsonlib.loads((Path(data_dir) / "agent_config.json").read_text())
    assert stored["job_boards"] == []
    for board in stored["job_boards"]:
        assert "domain" not in board
        assert "effective_signin_url" not in board
        assert "is_default" not in board


def test_put_default_board_with_signin_override_is_persisted(client, data_dir):
    resolved = client.get("/api/agent/config").json()["jobBoards"]
    for b in resolved:
        if b["source"] == "ashby":
            b["signinUrl"] = "https://custom.ashby.example/login"
    r = client.put("/api/agent/config", json={"jobBoards": resolved})
    assert r.status_code == 200
    ashby = next(b for b in r.json()["jobBoards"] if b["source"] == "ashby")
    assert ashby["effectiveSigninUrl"] == "https://custom.ashby.example/login"

    import json as jsonlib
    from pathlib import Path

    stored = jsonlib.loads((Path(data_dir) / "agent_config.json").read_text())
    assert any(b["source"] == "ashby" for b in stored["job_boards"])


def test_put_disabling_a_default_board_persists_and_drops_it_from_search_queries(client, data_dir):
    r = client.put("/api/agent/config", json={"jobBoards": [{"source": "ashby", "enabled": False}]})
    assert r.status_code == 200
    ashby = next(b for b in r.json()["jobBoards"] if b["source"] == "ashby")
    assert ashby["enabled"] is False
    assert ashby["isDefault"] is True

    import json as jsonlib
    from pathlib import Path

    stored = jsonlib.loads((Path(data_dir) / "agent_config.json").read_text())
    assert any(b["source"] == "ashby" and b["enabled"] is False for b in stored["job_boards"])

    client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "p", "enabled": True, "keywords": ["backend"]}]},
    )
    got = client.get("/api/agent/config").json()
    sources = {q["source"] for q in got["searchQueries"]}
    assert "jobs.ashbyhq.com" not in sources
    urls = [b["url"] for b in got["directBoards"]]
    assert "jobs.ashbyhq.com" not in urls


def test_put_reenabling_a_default_board_drops_the_stored_entry(client, data_dir):
    client.put("/api/agent/config", json={"jobBoards": [{"source": "ashby", "enabled": False}]})
    r = client.put("/api/agent/config", json={"jobBoards": [{"source": "ashby", "enabled": True}]})
    assert r.status_code == 200

    import json as jsonlib
    from pathlib import Path

    stored = jsonlib.loads((Path(data_dir) / "agent_config.json").read_text())
    assert stored["job_boards"] == []


def test_disabled_direct_custom_board_absent_from_direct_boards(client, data_dir):
    client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {"source": "custom-direct.example.com", "mode": "direct", "enabled": False}
            ],
            "profiles": [{"name": "p", "enabled": True, "keywords": ["backend"]}],
        },
    )
    got = client.get("/api/agent/config").json()
    assert got["directBoards"] == []


def test_search_queries_source_follows_resolved_boards_not_profile(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [{"source": "linkedin"}],
            "profiles": [{"name": "p", "enabled": True, "keywords": ["backend"]}],
        },
    )
    assert r.status_code == 200
    sources = {q["source"] for q in client.get("/api/agent/config").json()["searchQueries"]}
    assert sources == {
        "jobs.ashbyhq.com",
        "job-boards.greenhouse.io",
        "jobs.lever.co",
        "myworkdayjobs.com",
        "linkedin.com",
    }


def test_catalog_boards_return_mode_locked_true_and_their_fixed_mode(client, data_dir):
    got = client.get("/api/agent/config").json()
    by_source = {b["source"]: b for b in got["jobBoards"]}
    for source in ("ashby", "greenhouse", "lever", "workday"):
        assert by_source[source]["modeLocked"] is True
        assert by_source[source]["mode"] == "dork"


def test_custom_board_returns_mode_locked_false(client, data_dir):
    r = client.put("/api/agent/config", json={"jobBoards": [{"source": "custom.example.com", "mode": "direct"}]})
    assert r.status_code == 200
    custom = next(b for b in r.json()["jobBoards"] if b["source"] == "custom.example.com")
    assert custom["modeLocked"] is False
    assert custom["mode"] == "direct"


def test_mode_set_via_put_survives_a_subsequent_get(client, data_dir):
    """Regression: the truthcv/services/agent_config.py merge used to drop mode on save."""
    client.put("/api/agent/config", json={"jobBoards": [{"source": "custom.example.com", "mode": "direct"}]})
    got = client.get("/api/agent/config").json()
    custom = next(b for b in got["jobBoards"] if b["source"] == "custom.example.com")
    assert custom["mode"] == "direct"


def test_direct_boards_contains_only_direct_mode_boards(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {"source": "custom-direct.example.com", "mode": "direct"},
                {"source": "custom-dork.example.com", "mode": "dork"},
            ],
            "profiles": [
                {"name": "p", "enabled": True, "keywords": ["backend"]}
            ],
        },
    )
    assert r.status_code == 200
    got = client.get("/api/agent/config").json()
    urls = [b["url"] for b in got["directBoards"]]
    assert urls == ["custom-direct.example.com"]
    dork_sources = {q["source"] for q in got["searchQueries"]}
    assert "custom-dork.example.com" in dork_sources
    assert "custom-direct.example.com" not in dork_sources


def test_direct_boards_profile_entry_carries_locations_on_the_wire(client, data_dir):
    """Regression: DirectBoardProfileModel must carry locations to GET /api/agent/config.
    compose_direct_boards emits locations and locationRules, never remoteModel."""
    client.put(
        "/api/agent/config",
        json={
            "locationRules": [{"areas": ["Berlin", "Remote"], "workModes": ["hybrid"]}],
            "jobBoards": [{"source": "custom-direct.example.com", "mode": "direct"}],
            "profiles": [{"name": "p", "enabled": True, "keywords": ["backend"]}],
        },
    )
    got = client.get("/api/agent/config").json()
    board = next(b for b in got["directBoards"] if b["url"] == "custom-direct.example.com")
    profile_entry = next(p for p in board["profiles"] if p["profile"] == "p")
    assert profile_entry["locations"] == ["Berlin", "Remote"]
    assert profile_entry["locationRules"] == [{"areas": ["Berlin", "Remote"], "workModes": ["hybrid"]}]
    assert "remoteModel" not in profile_entry


def test_direct_boards_profile_entry_carries_title_keywords_on_the_wire(client, data_dir):
    """Regression: DirectBoardProfileModel used to drop title_keywords."""
    client.put(
        "/api/agent/config",
        json={
            "jobBoards": [{"source": "custom-direct.example.com", "mode": "direct"}],
            "profiles": [
                {
                    "name": "both",
                    "enabled": True,
                    "keywords": ["backend"],
                    "titleKeywords": ["Data Engineer"],
                },
                {"name": "titleonly", "enabled": True, "titleKeywords": ["Platform Engineer"]},
            ],
        },
    )
    got = client.get("/api/agent/config").json()
    board = next(b for b in got["directBoards"] if b["url"] == "custom-direct.example.com")
    entries = {p["profile"]: p for p in board["profiles"]}
    assert entries["both"]["titleKeywords"] == ["Data Engineer"]
    assert entries["titleonly"]["titleKeywords"] == ["Platform Engineer"]


def test_direct_boards_carries_posting_url_pattern(client, data_dir):
    """postingUrlPattern set on a direct-mode board reaches GET's directBoards."""
    client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "custom-direct.example.com",
                    "mode": "direct",
                    "postingUrlPattern": "https://custom-direct.example.com/jobs/*",
                }
            ],
        },
    )
    got = client.get("/api/agent/config").json()
    board = next(b for b in got["directBoards"] if b["url"] == "custom-direct.example.com")
    assert board["postingUrlPattern"] == "https://custom-direct.example.com/jobs/*"


def test_old_shape_config_migrates_job_boards_on_first_get(client, data_dir):
    import json as jsonlib
    from pathlib import Path

    (Path(data_dir) / "agent_config.json").write_text(
        jsonlib.dumps({"profiles": [{"name": "p", "preferred_sources": ["linkedin"]}]})
    )
    got = client.get("/api/agent/config").json()
    sources = {b["source"]: b["isDefault"] for b in got["jobBoards"]}
    assert sources.get("linkedin") is False


def test_search_queries_populated_after_put_of_enabled_profile(client, data_dir):
    """searchQueries is empty with no profiles, non-empty after an enabled,
    keyword-bearing profile is PUT — and the PUT itself is not rejected by
    AgentConfigUpdate's extra='forbid' (search_queries is response-only)."""
    assert client.get("/api/agent/config").json()["searchQueries"] == []

    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {
                    "name": "Senior Python",
                    "enabled": True,
                    "keywords": ["platform engineer"],
                }
            ]
        },
    )
    assert r.status_code == 200

    got = client.get("/api/agent/config").json()
    assert got["searchQueries"] != []
    assert got["searchQueries"][0]["query"].startswith("site:jobs.ashbyhq.com")


def test_title_keywords_round_trip_and_drive_search_queries(client, data_dir):
    """titleKeywords survives PUT/GET round-trip, and searchQueries built from
    it use the title keyword — not the non-title keywords — in the query."""
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {
                    "name": "Data Roles",
                    "enabled": True,
                    "keywords": ["SQL", "Airflow"],
                    "titleKeywords": ["Data Engineer"],
                }
            ]
        },
    )
    assert r.status_code == 200
    profile = r.json()["profiles"][0]
    assert profile["titleKeywords"] == ["Data Engineer"]

    got = client.get("/api/agent/config").json()
    got_profile = got["profiles"][0]
    assert got_profile["titleKeywords"] == ["Data Engineer"]

    queries = [q["query"] for q in got["searchQueries"]]
    assert queries
    assert any("Data Engineer" in q for q in queries)
    assert not any("SQL" in q for q in queries)
    assert not any("Airflow" in q for q in queries)


def test_profile_search_fields_round_trip_through_put_and_get(client, data_dir):
    """keywords survive a PUT then GET round-trip. Sources are no longer
    per-profile — see the jobBoards tests."""
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Senior Python", "enabled": True, "keywords": ["Python", "FastAPI"]}]},
    )
    assert r.status_code == 200
    assert r.json()["profiles"][0]["keywords"] == ["Python", "FastAPI"]
    assert client.get("/api/agent/config").json()["profiles"][0]["keywords"] == ["Python", "FastAPI"]


_SHARED_KEYS = ("locationRules", "acceptedRoleTypes", "rejectedRoleTypes")
_WIRE_RULES = [
    {"areas": ["Berlin", "Munich"], "workModes": ["hybrid", "on_site"]},
    {"areas": [], "workModes": ["remote"]},
]


def _put_rules(client, rules):
    """PUT ``rules`` as the shared locationRules; return the response."""
    return client.put("/api/agent/config", json={"locationRules": rules})


def test_get_returns_shared_criteria_top_level_and_no_profile_carries_them(client, data_dir):
    client.put(
        "/api/agent/config",
        json={
            "locationRules": _WIRE_RULES,
            "acceptedRoleTypes": ["backend"],
            "rejectedRoleTypes": ["intern"],
            "profiles": [{"name": "p", "enabled": True, "keywords": ["x"]}],
        },
    )
    got = client.get("/api/agent/config").json()
    assert got["locationRules"] == _WIRE_RULES
    assert got["acceptedRoleTypes"] == ["backend"]
    assert got["rejectedRoleTypes"] == ["intern"]
    assert got["profiles"]
    for profile in got["profiles"]:
        for key in (*_SHARED_KEYS, "locations", "remoteModel"):
            assert key not in profile


@pytest.mark.parametrize("key, value", [
    ("locationRules", [{"areas": ["Lisbon"], "workModes": ["on_site"]}]),
    ("acceptedRoleTypes", ["data"]),
    ("rejectedRoleTypes", ["manager"]),
])
def test_put_of_one_shared_key_round_trips_and_leaves_the_rest(client, data_dir, key, value):
    seed = {
        "locationRules": _WIRE_RULES,
        "acceptedRoleTypes": ["backend"],
        "rejectedRoleTypes": ["intern"],
        "profiles": [{"name": "p", "enabled": True, "keywords": ["x"]}],
        "mode": "semi",
    }
    before = client.put("/api/agent/config", json=seed).json()
    r = client.put("/api/agent/config", json={key: value})
    assert r.status_code == 200
    assert r.json()[key] == value
    assert client.get("/api/agent/config").json()[key] == value
    for other in (*_SHARED_KEYS, "profiles", "mode"):
        if other != key:
            assert r.json()[other] == before[other]


def test_put_without_shared_keys_leaves_them_unchanged(client, data_dir):
    client.put("/api/agent/config", json={"locationRules": _WIRE_RULES, "acceptedRoleTypes": ["a"]})
    client.put("/api/agent/config", json={"mode": "off"})
    got = client.get("/api/agent/config").json()
    assert got["locationRules"] == _WIRE_RULES
    assert got["acceptedRoleTypes"] == ["a"]


def test_null_shared_keys_leave_them_unchanged(client, data_dir):
    client.put("/api/agent/config", json={"locationRules": _WIRE_RULES, "rejectedRoleTypes": ["a"]})
    r = client.put(
        "/api/agent/config",
        json={"locationRules": None, "acceptedRoleTypes": None, "rejectedRoleTypes": None},
    )
    assert r.status_code == 200
    assert r.json()["locationRules"] == _WIRE_RULES
    assert r.json()["rejectedRoleTypes"] == ["a"]


@pytest.mark.parametrize("key, seeded", [
    ("locationRules", _WIRE_RULES),
    ("acceptedRoleTypes", ["backend"]),
    ("rejectedRoleTypes", ["intern"]),
])
def test_empty_list_clears_a_shared_key(client, data_dir, key, seeded):
    client.put("/api/agent/config", json={key: seeded})
    r = client.put("/api/agent/config", json={key: []})
    assert r.status_code == 200
    assert r.json()[key] == []
    assert client.get("/api/agent/config").json()[key] == []


@pytest.mark.parametrize("key", ["acceptedRoleTypes", "rejectedRoleTypes"])
def test_role_types_comma_string_is_split(client, data_dir, key):
    r = client.put("/api/agent/config", json={key: " backend, ,data engineer "})
    assert r.status_code == 200
    assert r.json()[key] == ["backend", "data engineer"]


def test_location_rule_comma_string_areas_are_split(client, data_dir):
    r = _put_rules(client, [{"areas": " Berlin, ,Munich ", "workModes": ["remote"]}])
    assert r.status_code == 200
    assert r.json()["locationRules"][0]["areas"] == ["Berlin", "Munich"]


def test_location_rule_unknown_work_mode_is_422_naming_allowed_values(client, data_dir):
    r = _put_rules(client, [{"areas": ["Berlin"], "workModes": ["teleport"]}])
    assert r.status_code == 422
    for allowed in ("remote", "hybrid", "on_site"):
        assert allowed in r.text


def test_location_rule_empty_work_modes_is_422(client, data_dir):
    assert _put_rules(client, [{"areas": ["Berlin"], "workModes": []}]).status_code == 422


def test_location_rule_office_alias_is_stored_as_on_site_and_duplicates_collapse(client, data_dir):
    r = _put_rules(client, [{"areas": ["Berlin"], "workModes": ["office", "on_site", "remote"]}])
    assert r.status_code == 200
    assert r.json()["locationRules"][0]["workModes"] == ["remote", "on_site"]
    got = client.get("/api/agent/config").json()
    assert got["locationRules"][0]["workModes"] == ["remote", "on_site"]


def test_profile_still_sending_shared_keys_is_accepted_and_ignored(client, data_dir):
    """JobProfileModel keeps pydantic's default extra="ignore": keys it no
    longer declares are dropped silently, never rejected, stored or echoed."""
    client.put("/api/agent/config", json={"locationRules": _WIRE_RULES, "rejectedRoleTypes": ["intern"]})
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {
                    "name": "p",
                    "enabled": True,
                    "keywords": ["x"],
                    "locationRules": [{"areas": ["Lisbon"], "workModes": ["on_site"]}],
                    "acceptedRoleTypes": ["data"],
                    "rejectedRoleTypes": ["manager"],
                    "locations": ["Paris"],
                    "remoteModel": "remote",
                }
            ]
        },
    )
    assert r.status_code == 200
    body = r.json()
    for key in (*_SHARED_KEYS, "locations", "remoteModel"):
        assert key not in body["profiles"][0]
    assert body["locationRules"] == _WIRE_RULES
    assert body["acceptedRoleTypes"] == []
    assert body["rejectedRoleTypes"] == ["intern"]


def test_config_stored_in_the_per_profile_shape_returns_the_union_at_top_level(client, data_dir):
    import json as jsonlib

    (data_dir / "agent_config.json").write_text(
        jsonlib.dumps({
            "profiles": [
                {
                    "name": "a",
                    "location_rules": [{"areas": ["Berlin"], "work_modes": ["hybrid"]}],
                    "accepted_role_types": ["backend"],
                    "rejected_role_types": ["intern"],
                },
                {
                    "name": "b",
                    "location_rules": [
                        {"areas": ["Berlin"], "work_modes": ["hybrid"]},
                        {"areas": [], "work_modes": ["remote"]},
                    ],
                    "accepted_role_types": ["backend", "data"],
                    "rejected_role_types": ["intern", "manager"],
                },
            ]
        }),
        encoding="utf-8",
    )
    got = client.get("/api/agent/config").json()
    assert got["locationRules"] == [
        {"areas": ["Berlin"], "workModes": ["hybrid"]},
        {"areas": [], "workModes": ["remote"]},
    ]
    assert got["acceptedRoleTypes"] == ["backend", "data"]
    assert got["rejectedRoleTypes"] == ["intern", "manager"]
    for profile in got["profiles"]:
        for key in _SHARED_KEYS:
            assert key not in profile


def test_job_boards_round_trip_source_and_signin_url(client, data_dir):
    """jobBoards survive a PUT then GET round-trip: a known non-default
    source and a custom domain with an explicit signinUrl."""
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {"source": "linkedin"},
                {"source": "jobs.acme.com", "signinUrl": "https://acme.com/login"},
            ]
        },
    )
    assert r.status_code == 200
    got = {b["source"]: b for b in client.get("/api/agent/config").json()["jobBoards"]}
    assert got["linkedin"]["isDefault"] is False
    assert got["jobs.acme.com"]["signinUrl"] == "https://acme.com/login"
    assert got["jobs.acme.com"]["effectiveSigninUrl"] == "https://acme.com/login"


def test_job_boards_round_trip_search_url(client, data_dir):
    """searchUrl survives a PUT then GET round-trip for a custom board."""
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "jobs.acme.com",
                    "searchUrl": "https://jobs.acme.com/search?q={keywords}",
                },
            ]
        },
    )
    assert r.status_code == 200
    got = {b["source"]: b for b in client.get("/api/agent/config").json()["jobBoards"]}
    assert got["jobs.acme.com"]["searchUrl"] == "https://jobs.acme.com/search?q={keywords}"


def test_job_boards_round_trip_posting_url_pattern_added_board(client, data_dir):
    """postingUrlPattern survives a PUT then GET round-trip for a custom board."""
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "jobs.acme.com",
                    "postingUrlPattern": "https://jobs.acme.com/jobs/*",
                },
            ]
        },
    )
    assert r.status_code == 200
    got = {b["source"]: b for b in client.get("/api/agent/config").json()["jobBoards"]}
    assert got["jobs.acme.com"]["postingUrlPattern"] == "https://jobs.acme.com/jobs/*"


def test_job_boards_round_trip_posting_url_pattern_default_board_override(client, data_dir):
    """A default-source override carrying only postingUrlPattern (no signinUrl) is kept, not dropped."""
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "linkedin",
                    "postingUrlPattern": "https://www.linkedin.com/jobs/view/*",
                },
            ]
        },
    )
    assert r.status_code == 200
    got = {b["source"]: b for b in client.get("/api/agent/config").json()["jobBoards"]}
    assert got["linkedin"]["postingUrlPattern"] == "https://www.linkedin.com/jobs/view/*"


def test_put_rejects_posting_url_pattern_bad_scheme(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"jobBoards": [{"source": "jobs.acme.com", "postingUrlPattern": "ftp://x/*"}]},
    )
    assert r.status_code == 422


def test_put_rejects_posting_url_pattern_bad_host(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"jobBoards": [{"source": "jobs.acme.com", "postingUrlPattern": "https://*.x.com/jobs"}]},
    )
    assert r.status_code == 422


def test_put_rejects_search_url_missing_keywords_placeholder(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"jobBoards": [{"source": "jobs.acme.com", "searchUrl": "https://jobs.acme.com/search?q=x"}]},
    )
    assert r.status_code == 422


def test_put_rejects_search_url_non_http_scheme(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"jobBoards": [{"source": "jobs.acme.com", "searchUrl": "ftp://jobs.acme.com/search?q={keywords}"}]},
    )
    assert r.status_code == 422


def test_put_rejects_search_url_unknown_placeholder(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "jobs.acme.com",
                    "searchUrl": "https://jobs.acme.com/search?q={keywords}&x={foo}",
                }
            ]
        },
    )
    assert r.status_code == 422


def test_put_rejects_search_url_malformed_braces(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "jobs.acme.com",
                    "searchUrl": "https://x/s?q={keywords}&f={foo{location}}",
                }
            ]
        },
    )
    assert r.status_code == 422


def test_put_rejects_search_url_stray_closing_brace(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"jobBoards": [{"source": "jobs.acme.com", "searchUrl": "https://x/s?q={keywords}}"}]},
    )
    assert r.status_code == 422


def test_get_with_invalid_stored_search_url_returns_200_with_empty(client, data_dir):
    (data_dir / "agent_config.json").write_text(
        '{"job_boards": [{"source": "jobs.acme.com", "search_url": "ftp://x/?q={keywords}"}]}',
        encoding="utf-8",
    )
    r = client.get("/api/agent/config")
    assert r.status_code == 200
    got = {b["source"]: b for b in r.json()["jobBoards"]}
    assert got["jobs.acme.com"]["searchUrl"] == ""


def test_put_merges_partial(client, data_dir):
    r = client.put("/api/agent/config", json={"mode": "off"})
    assert r.status_code == 200
    assert r.json()["mode"] == "off"
    assert r.json()["runAt"] == ["09:00", "15:00"]  # untouched


def test_put_blocklist_strips_and_drops_empties(client, data_dir):
    r = client.put("/api/agent/config", json={"blockedCompanies": [" Acme ", "", "  "]})
    assert r.json()["blockedCompanies"] == ["Acme"]


def _screening_with_approval(company: str, approval: str, url: str):
    """Record a passed screening for ``company`` and set its approval state."""
    from truthcv.domain.screening import store as screening_store

    s = screening_store.create({
        "company": company, "role": "Dev", "url": url,
        "verdict": "passed", "reason": "Good fit.",
    })
    return screening_store.set_approval(s.id, approval)


def _reload(screening_id: str):
    """Fetch the stored screening fresh from the store."""
    from truthcv.domain.screening import store as screening_store

    return screening_store.get(screening_id)


def test_put_blocklist_sweeps_queued_screenings_of_blocked_company(client, data_dir):
    pending = _screening_with_approval("Acme", "pending", "https://acme.example/jobs/1")
    approved = _screening_with_approval("Acme", "approved", "https://acme.example/jobs/2")
    r = client.put("/api/agent/config", json={"blockedCompanies": ["Acme"]})
    assert r.status_code == 200
    for original in (pending, approved):
        got = _reload(original.id)
        assert got.verdict == "rejected"
        assert got.failing_criterion == "company_blocked"
        assert got.reason == "Company is on the blocklist. Good fit."
        assert got.approval not in ("pending", "approved")
    # A second save does not stack the prefix.
    client.put("/api/agent/config", json={"blockedCompanies": ["Acme"]})
    assert _reload(pending.id).reason == "Company is on the blocklist. Good fit."


def test_put_blocklist_writes_screenings_once_and_leaves_others_untouched(client, data_dir, monkeypatch):
    """Sweeping several queued screenings is one write of screenings.json, not one per record."""
    from truthcv.domain.screening import store as screening_store

    matching = [_screening_with_approval("Acme", "pending", f"https://acme.example/jobs/{n}") for n in (1, 2, 3)]
    other = _screening_with_approval("Globex", "pending", "https://globex.example/jobs/1")
    calls = []
    real = screening_store._write_all
    monkeypatch.setattr(screening_store, "_write_all", lambda s: (calls.append(1), real(s))[1])
    r = client.put("/api/agent/config", json={"blockedCompanies": ["Acme"]})
    assert r.status_code == 200
    assert len(calls) == 1
    assert all(_reload(s.id).approval == "rejected" for s in matching)
    assert _reload(other.id).to_dict() == other.to_dict()


def test_put_blocklist_leaves_applied_screenings_unchanged(client, data_dir):
    applied = _screening_with_approval("Acme", "applied", "https://acme.example/jobs/3")
    client.put("/api/agent/config", json={"blockedCompanies": ["Acme"]})
    assert _reload(applied.id).to_dict() == applied.to_dict()


def test_put_blocklist_leaves_other_companies_unchanged(client, data_dir):
    other = _screening_with_approval("Globex", "pending", "https://globex.example/jobs/1")
    client.put("/api/agent/config", json={"blockedCompanies": ["Acme"]})
    assert _reload(other.id).to_dict() == other.to_dict()


def test_put_blocklist_sweeps_legal_suffix_variant(client, data_dir):
    queued = _screening_with_approval("Zalando SE", "approved", "https://zalando.example/jobs/1")
    client.put("/api/agent/config", json={"blockedCompanies": ["Zalando"]})
    got = _reload(queued.id)
    assert got.failing_criterion == "company_blocked"
    assert got.approval == "rejected"


def test_put_without_blocklist_sweeps_nothing(client, data_dir):
    from truthcv.domain.agentconfig import store as agent_config_store

    # Blocked directly in the store, so only a PUT carrying the blocklist
    # could sweep; this one does not carry it.
    queued = _screening_with_approval("Acme", "pending", "https://acme.example/jobs/4")
    cfg = agent_config_store.load()
    cfg.blocked_companies = ["Acme"]
    agent_config_store.save(cfg)
    client.put("/api/agent/config", json={"mode": "off"})
    assert _reload(queued.id).to_dict() == queued.to_dict()


def test_put_rejects_bad_time(client, data_dir):
    assert client.put("/api/agent/config", json={"runAt": ["9:00"]}).status_code == 422
    assert client.put("/api/agent/config", json={"runAt": ["25:00"]}).status_code == 422
    assert client.put("/api/agent/config", json={"runAt": []}).status_code == 422


def test_put_rejects_bad_day(client, data_dir):
    assert client.put("/api/agent/config", json={"runDays": ["monday"]}).status_code == 422
    assert client.put("/api/agent/config", json={"runDays": []}).status_code == 422


def test_put_dedups_run_days_preserving_order(client, data_dir):
    r = client.put("/api/agent/config", json={"runDays": ["mon", "mon", "tue"]})
    assert r.status_code == 200
    assert r.json()["runDays"] == ["mon", "tue"]


def test_put_explicit_nulls_do_not_reset_fields(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"mode": "off", "blockedCompanies": ["Acme"]},
    )
    assert r.status_code == 200
    assert r.json()["mode"] == "off"
    assert r.json()["blockedCompanies"] == ["Acme"]

    r = client.put(
        "/api/agent/config",
        json={"mode": None, "blockedCompanies": None},
    )
    assert r.status_code == 200
    assert r.json()["mode"] == "off"
    assert r.json()["blockedCompanies"] == ["Acme"]


def test_put_run_timezone_accepts_valid_zone(client, data_dir):
    r = client.put("/api/agent/config", json={"runTimezone": "Europe/Berlin"})
    assert r.status_code == 200
    assert r.json()["runTimezone"] == "Europe/Berlin"


def test_put_run_timezone_rejects_unknown_zone(client, data_dir):
    assert client.put("/api/agent/config", json={"runTimezone": "Mars/Olympus"}).status_code == 422


def test_put_omitting_run_timezone_leaves_stored_zone_untouched(client, data_dir):
    """PUT merges: an unrelated edit must not reset a stored timezone."""
    r = client.put("/api/agent/config", json={"runTimezone": "Europe/Berlin"})
    assert r.status_code == 200
    client.put("/api/agent/config", json={"runAt": ["10:00"]})
    assert client.get("/api/agent/config").json()["runTimezone"] == "Europe/Berlin"


def test_put_target_companies_accepts_comma_delimited_string(client, data_dir):
    r = client.put("/api/agent/config", json={"targetCompanies": "Google, Acme GmbH, Apple"})
    assert r.status_code == 200
    assert r.json()["targetCompanies"] == ["Google", "Acme GmbH", "Apple"]


def test_put_target_companies_accepts_list(client, data_dir):
    r = client.put("/api/agent/config", json={"targetCompanies": ["Google", "Acme"]})
    assert r.status_code == 200
    assert r.json()["targetCompanies"] == ["Google", "Acme"]


def test_put_rejects_cooldown_days_negative(client, data_dir):
    assert client.put("/api/agent/config", json={"cooldownDays": -1}).status_code == 422


def test_put_accepts_cooldown_days_zero_and_positive(client, data_dir):
    r = client.put("/api/agent/config", json={"cooldownDays": 0})
    assert r.status_code == 200
    assert r.json()["cooldownDays"] == 0

    r = client.put("/api/agent/config", json={"cooldownDays": 30})
    assert r.status_code == 200
    assert r.json()["cooldownDays"] == 30


def test_put_rejects_max_applications_per_run_less_than_one(client, data_dir):
    assert client.put("/api/agent/config", json={"maxApplicationsPerRun": 0}).status_code == 422
    assert client.put("/api/agent/config", json={"maxApplicationsPerRun": -5}).status_code == 422


def test_put_accepts_max_applications_per_run_one_or_more(client, data_dir):
    r = client.put("/api/agent/config", json={"maxApplicationsPerRun": 1})
    assert r.status_code == 200
    assert r.json()["maxApplicationsPerRun"] == 1

    r = client.put("/api/agent/config", json={"maxApplicationsPerRun": 10})
    assert r.status_code == 200
    assert r.json()["maxApplicationsPerRun"] == 10


def test_put_rejects_profile_with_empty_name(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "", "enabled": True}]},
    )
    assert r.status_code == 422


def test_put_rejects_duplicate_profile_names(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {"name": "Senior Python", "enabled": True},
                {"name": "Senior Python", "enabled": False},
            ]
        },
    )
    assert r.status_code == 422


def test_put_rejects_salary_values_not_greater_than_zero(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Test", "salaryFloor": 0}]},
    )
    assert r.status_code == 422

    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Test", "salaryAskMin": -1000}]},
    )
    assert r.status_code == 422


def test_put_rejects_salary_ordering_violations(client, data_dir):
    # floor > ask_min
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {
                    "name": "Test",
                    "salaryFloor": 100000,
                    "salaryAskMin": 90000,
                }
            ]
        },
    )
    assert r.status_code == 422

    # ask_min > ask_max
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {
                    "name": "Test",
                    "salaryAskMin": 110000,
                    "salaryAskMax": 100000,
                }
            ]
        },
    )
    assert r.status_code == 422


def test_put_accepts_valid_salary_range(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [
                {
                    "name": "Senior Python",
                    "salaryFloor": 90000,
                    "salaryAskMin": 100000,
                    "salaryAskMax": 130000,
                }
            ]
        },
    )
    assert r.status_code == 200
    profile = r.json()["profiles"][0]
    assert profile["salaryFloor"] == 90000
    assert profile["salaryAskMin"] == 100000
    assert profile["salaryAskMax"] == 130000


def test_currency_survives_the_wire_and_defaults_to_none(client, data_dir):
    """A profile's currency must round-trip through PUT and GET.

    recommend_salary formats its figure with the profile's currency, so a save
    that silently reset it to a regional default would make the agent quote
    the wrong unit. A profile saved without a currency stays unset (None) —
    there is no eurozone default to inherit.
    """
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "UK", "currency": "GBP", "salaryAskMin": 80000}]},
    )
    assert r.status_code == 200
    assert r.json()["profiles"][0]["currency"] == "GBP"

    assert client.get("/api/agent/config").json()["profiles"][0]["currency"] == "GBP"

    r = client.put("/api/agent/config", json={"profiles": [{"name": "Default"}]})
    assert r.json()["profiles"][0]["currency"] is None


def test_put_rejects_glassdoor_min_out_of_range(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Test", "glassdoorMin": -0.5}]},
    )
    assert r.status_code == 422

    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Test", "glassdoorMin": 5.5}]},
    )
    assert r.status_code == 422


def test_put_accepts_glassdoor_min_in_range(client, data_dir):
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Test", "glassdoorMin": 3.5}]},
    )
    assert r.status_code == 200
    assert r.json()["profiles"][0]["glassdoorMin"] == 3.5


def test_get_returns_resolved_boards_for_target_companies(client, data_dir):
    """GET /api/agent/config includes resolved boards for watchlist companies."""
    from truthcv.domain.companyboards import store as board_store
    
    # Configure target companies
    r = client.put("/api/agent/config", json={"targetCompanies": ["Google", "Apple"]})
    assert r.status_code == 200
    
    # Record boards
    board_store.record("Google", "https://careers.google.com", "Lever")
    board_store.record("Apple", "https://careers.apple.com", "Greenhouse")
    board_store.record("Microsoft", "https://careers.microsoft.com", "Workable")
    
    # GET should return only Google and Apple boards
    r = client.get("/api/agent/config")
    assert r.status_code == 200
    boards = r.json()["companyBoards"]
    company_names = {b["company"] for b in boards}
    assert "Google" in company_names
    assert "Apple" in company_names
    assert "Microsoft" not in company_names


def test_get_returns_resolved_boards_for_suffix_equivalent_target_company(client, data_dir):
    """A target company matches a board recorded under a legal-entity-suffix variant.

    The match is by identity key (truthcv.infra.identity.company.company_identity_key), so
    a target company "RobCo" also picks up a board recorded as "RobCo GmbH".
    """
    from truthcv.domain.companyboards import store as board_store

    r = client.put("/api/agent/config", json={"targetCompanies": ["RobCo"]})
    assert r.status_code == 200

    board_store.record("RobCo GmbH", "https://careers.robco.example.com", "Greenhouse")
    board_store.record("Microsoft", "https://careers.microsoft.com", "Workable")

    r = client.get("/api/agent/config")
    assert r.status_code == 200
    boards = r.json()["companyBoards"]
    company_names = {b["company"] for b in boards}
    assert "RobCo GmbH" in company_names
    assert "Microsoft" not in company_names


def test_get_omits_boards_for_removed_target_companies(client, data_dir):
    """Boards for companies removed from watchlist are pruned."""
    from truthcv.domain.companyboards import store as board_store
    
    # Set targets
    client.put("/api/agent/config", json={"targetCompanies": ["Google"]})
    
    # Record board
    board_store.record("Google", "https://careers.google.com")
    
    # Verify it's returned
    r = client.get("/api/agent/config")
    assert len(r.json()["companyBoards"]) == 1
    
    # Remove from watchlist
    client.put("/api/agent/config", json={"targetCompanies": []})
    
    # Board should be pruned
    r = client.get("/api/agent/config")
    assert len(r.json()["companyBoards"]) == 0


def test_put_rejects_unknown_fields_including_company_boards(client, data_dir):
    """PUT /api/agent/config rejects any undeclared field, companyBoards included.

    AgentConfigUpdate sets extra="forbid" (needed to reject writes to the
    derived `enabled` field), so this 422s for the same reason it would for
    any field nobody has ever heard of — that part of the coverage is generic,
    not companyBoards-specific. What IS specific to companyBoards is the
    second assertion below: it is a server-resolved, read-only field, so it
    must never land in the stored config even if the reject-unknown-fields
    behavior above were ever loosened.
    """
    from truthcv.domain.agentconfig import store as agent_config_store

    r = client.put(
        "/api/agent/config",
        json={"companyBoards": [{"company": "Fake", "careersUrl": "fake.com"}]},
    )
    assert r.status_code == 422
    # companyBoards should not be in the stored config
    assert "company_boards" not in agent_config_store.load().to_dict()


def test_put_profiles_replace_wholesale_not_merge(client, data_dir):
    # First PUT: store a profile
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Profile1", "enabled": True}]},
    )
    assert r.status_code == 200
    assert len(r.json()["profiles"]) == 1
    assert r.json()["profiles"][0]["name"] == "Profile1"

    # Second PUT with a different profile list: should replace, not append
    r = client.put(
        "/api/agent/config",
        json={"profiles": [{"name": "Profile2", "enabled": False}]},
    )
    assert r.status_code == 200
    assert len(r.json()["profiles"]) == 1
    assert r.json()["profiles"][0]["name"] == "Profile2"
    assert r.json()["profiles"][0]["enabled"] is False


def test_put_schedule_only_leaves_profiles_intact(client, data_dir):
    # Store both profiles and schedule
    r = client.put(
        "/api/agent/config",
        json={
            "profiles": [{"name": "Senior Python", "enabled": True}],
            "runAt": ["09:00"],
            "runDays": ["mon", "tue"],
        },
    )
    assert r.status_code == 200
    assert len(r.json()["profiles"]) == 1
    assert r.json()["profiles"][0]["name"] == "Senior Python"
    assert r.json()["runAt"] == ["09:00"]

    # PUT only the schedule (no profiles field)
    r = client.put(
        "/api/agent/config",
        json={"runAt": ["14:00"]},
    )
    assert r.status_code == 200
    # Profiles should remain unchanged
    assert len(r.json()["profiles"]) == 1
    assert r.json()["profiles"][0]["name"] == "Senior Python"
    # Schedule should be updated
    assert r.json()["runAt"] == ["14:00"]
    assert r.json()["runDays"] == ["mon", "tue"]  # unchanged from before


def test_put_target_companies_and_globals_merge_separately(client, data_dir):
    # Store all fields
    r = client.put(
        "/api/agent/config",
        json={
            "targetCompanies": ["Google", "Apple"],
            "cooldownDays": 30,
            "maxApplicationsPerRun": 5,
        },
    )
    assert r.status_code == 200
    assert r.json()["targetCompanies"] == ["Google", "Apple"]
    assert r.json()["cooldownDays"] == 30
    assert r.json()["maxApplicationsPerRun"] == 5

    # PUT only cooldownDays
    r = client.put(
        "/api/agent/config",
        json={"cooldownDays": 14},
    )
    assert r.status_code == 200
    # Both other fields should remain unchanged
    assert r.json()["targetCompanies"] == ["Google", "Apple"]
    assert r.json()["cooldownDays"] == 14
    assert r.json()["maxApplicationsPerRun"] == 5


def test_put_accepts_new_cooldown_windows(client, data_dir):
    """cooldownDaysSameRole / cooldownDaysSameCompany round-trip through PUT/GET."""
    r = client.put(
        "/api/agent/config",
        json={"cooldownDaysSameRole": 90, "cooldownDaysSameCompany": 30},
    )
    assert r.status_code == 200
    assert r.json()["cooldownDaysSameRole"] == 90
    assert r.json()["cooldownDaysSameCompany"] == 30
    got = client.get("/api/agent/config").json()
    assert got["cooldownDaysSameRole"] == 90
    assert got["cooldownDaysSameCompany"] == 30


def test_put_rejects_negative_cooldown_windows(client, data_dir):
    for field in ("cooldownDaysSameRole", "cooldownDaysSameCompany"):
        r = client.put("/api/agent/config", json={field: -1})
        assert r.status_code == 422, field


def test_omitted_cooldown_window_leaves_stored_value(data_dir, client):
    """Merge semantics: an omitted window keeps its stored value."""
    client.put("/api/agent/config", json={"cooldownDaysSameRole": 90})
    # A later PUT that omits the window must not reset it.
    r = client.put("/api/agent/config", json={"mode": "semi"})
    assert r.status_code == 200
    assert r.json()["cooldownDaysSameRole"] == 90


def test_get_returns_mode_and_derived_enabled(client, data_dir):
    r = client.get("/api/agent/config")
    assert r.status_code == 200
    assert r.json()["mode"] == "full"
    assert r.json()["enabled"] is True


def test_put_sets_mode(client, data_dir):
    r = client.put("/api/agent/config", json={"mode": "semi"})
    assert r.status_code == 200
    assert r.json()["mode"] == "semi"
    assert r.json()["enabled"] is True
    assert client.get("/api/agent/config").json()["mode"] == "semi"


def test_put_off_derives_enabled_false(client, data_dir):
    assert client.put("/api/agent/config", json={"mode": "off"}).json()["enabled"] is False


def test_put_rejects_an_unknown_mode(client, data_dir):
    assert client.put("/api/agent/config", json={"mode": "sideways"}).status_code == 422


def test_put_ignores_enabled(client, data_dir):
    """`enabled` is derived. Accepting a write to it would give one piece of
    state two writers."""
    client.put("/api/agent/config", json={"mode": "semi"})
    r = client.put("/api/agent/config", json={"enabled": False})
    assert r.status_code == 422
    assert client.get("/api/agent/config").json()["mode"] == "semi"


# ---------------------------------------------------------------------------
# maxPostingAgeDays — the discovery freshness window
# ---------------------------------------------------------------------------

class TestMaxPostingAgeDays:
    def test_round_trips_through_put_and_get(self, client, data_dir):
        r = client.put("/api/agent/config", json={"maxPostingAgeDays": 14})
        assert r.status_code == 200
        assert r.json()["maxPostingAgeDays"] == 14
        assert client.get("/api/agent/config").json()["maxPostingAgeDays"] == 14

    def test_zero_is_accepted_and_means_no_window(self, client, data_dir):
        """0 is a real choice here, not a missing value — it disables the window."""
        r = client.put("/api/agent/config", json={"maxPostingAgeDays": 0})
        assert r.status_code == 200
        assert r.json()["maxPostingAgeDays"] == 0

    def test_null_clears_the_window(self, client, data_dir):
        """Emptying the box on the Agents page must actually unset the window.

        The route used to merge with exclude_none, so a null read as "not
        sent": the stored value survived and the UI repainted it next to a
        "saved" indicator, with no way back to unset.
        """
        client.put("/api/agent/config", json={"maxPostingAgeDays": 30})
        r = client.put("/api/agent/config", json={"maxPostingAgeDays": None})
        assert r.status_code == 200
        assert r.json()["maxPostingAgeDays"] is None
        assert client.get("/api/agent/config").json()["maxPostingAgeDays"] is None

    def test_omitting_the_key_still_leaves_the_window_alone(self, client, data_dir):
        """Clearing requires SENDING null — an unrelated PUT must not wipe it."""
        client.put("/api/agent/config", json={"maxPostingAgeDays": 21})
        client.put("/api/agent/config", json={"targetCompanies": ["Acme"]})
        assert client.get("/api/agent/config").json()["maxPostingAgeDays"] == 21

    def test_a_null_does_not_clear_unrelated_fields(self, client, data_dir):
        """Only the keys actually sent are touched."""
        client.put("/api/agent/config", json={"maxPostingAgeDays": 21, "cooldownDays": 45})
        client.put("/api/agent/config", json={"maxPostingAgeDays": None})
        body = client.get("/api/agent/config").json()
        assert body["maxPostingAgeDays"] is None
        assert body["cooldownDays"] == 45

    def test_negative_is_rejected(self, client, data_dir):
        assert client.put("/api/agent/config", json={"maxPostingAgeDays": -1}).status_code == 422

    def test_absurd_value_is_rejected(self, client, data_dir):
        """A typo'd 3650 must not read as a deliberate ten-year window."""
        assert client.put("/api/agent/config", json={"maxPostingAgeDays": 3650}).status_code == 422

    def test_defaults_to_null_when_never_configured(self, client, data_dir):
        assert client.get("/api/agent/config").json()["maxPostingAgeDays"] is None

    def test_window_does_not_shape_the_composed_search_urls(self, client, data_dir):
        """maxPostingAgeDays is only the hard filter; dork recency is separate."""
        client.put(
            "/api/agent/config",
            json={
                "maxPostingAgeDays": 3,
                "profiles": [{"name": "p", "enabled": True, "keywords": ["backend"]}],
            },
        )
        queries = client.get("/api/agent/config").json()["searchQueries"]
        assert queries
        assert all("tbs=" not in q["url"] for q in queries)
        assert all("after:" in q["query"] for q in queries)


def test_get_search_queries_carry_all_deduped_profiles(tmp_path, monkeypatch):
    """Two profiles composing the same dork URL both survive the GET response."""
    from truthcv.domain.agentconfig.dorks import compose_queries
    from truthcv.domain.agentconfig.store import JobProfile, SharedCriteria

    profiles = [
        JobProfile(name="a", keywords=["backend"], enabled=True),
        JobProfile(name="b", keywords=["backend"], enabled=True),
    ]
    queries = compose_queries(profiles, "d", ["ashby"], shared=SharedCriteria())
    shared = [q for q in queries if q.get("profiles") == ["a", "b"]]
    assert shared, queries
    from truthcv.adapters.http.schemas import SearchQueryModel

    dumped = SearchQueryModel.model_validate(shared[0]).model_dump(by_alias=True)
    assert dumped["profiles"] == ["a", "b"]
    assert dumped["profile"] == "a"


class TestDorkRecency:
    def test_round_trips_through_put_and_get(self, client, data_dir):
        r = client.put("/api/agent/config", json={"dorkRecency": "w"})
        assert r.status_code == 200
        assert r.json()["dorkRecency"] == "w"
        assert client.get("/api/agent/config").json()["dorkRecency"] == "w"

    def test_reaches_the_composed_search_urls(self, client, data_dir):
        client.put(
            "/api/agent/config",
            json={
                "dorkRecency": "m",
                "profiles": [{"name": "p", "enabled": True, "keywords": ["backend"]}],
            },
        )
        queries = client.get("/api/agent/config").json()["searchQueries"]
        assert queries
        assert all("after:" in q["query"] for q in queries)
        assert all("after:" in unquote_plus(q["url"]) for q in queries)
        assert all("tbs=" not in q["url"] for q in queries)

    def test_partial_put_preserves_it(self, client, data_dir):
        client.put("/api/agent/config", json={"dorkRecency": "y"})
        client.put("/api/agent/config", json={"targetCompanies": ["Acme"]})
        assert client.get("/api/agent/config").json()["dorkRecency"] == "y"

    def test_invalid_value_is_rejected(self, client, data_dir):
        assert client.put("/api/agent/config", json={"dorkRecency": "x"}).status_code == 422

    def test_past_hour_is_no_longer_accepted(self, client, data_dir):
        assert client.put("/api/agent/config", json={"dorkRecency": "h"}).status_code == 422

    def test_defaults_to_w_for_stored_config_missing_the_key(self, client, data_dir):
        import json as _json
        from truthcv.domain.agentconfig import store

        store.config_path().write_text(_json.dumps({"mode": "full"}), encoding="utf-8")
        assert client.get("/api/agent/config").json()["dorkRecency"] == "w"

    def test_omitting_the_field_leaves_a_stored_window_untouched(self, client, data_dir):
        """PUT merges: an unrelated edit must not clear the window."""
        client.put("/api/agent/config", json={"maxPostingAgeDays": 21})
        client.put("/api/agent/config", json={"targetCompanies": ["Acme"]})
        assert client.get("/api/agent/config").json()["maxPostingAgeDays"] == 21


_RULES = [
    {"areas": ["Berlin"], "work_modes": ["hybrid", "on_site"]},
    {"areas": [], "work_modes": ["remote"]},
]
_OTHER_RULES = [{"areas": ["Lisbon"], "work_modes": ["on_site"]}]
_PROFILE = {"name": "p", "enabled": True, "keywords": ["backend"]}


def _stored() -> dict:
    """The stored config as its own dict."""
    from truthcv.domain.agentconfig import store

    return store.load().to_dict()


def _seed_full_shared():
    """Store a profile plus a distinct value under each shared key."""
    _seed_shared(
        profiles=[_PROFILE],
        location_rules=_RULES,
        accepted_role_types=["backend"],
        rejected_role_types=["intern"],
    )


def test_service_put_round_trips_location_rules(data_dir):
    """location_rules sent at the top level are stored and read back verbatim."""
    _seed_shared(location_rules=_RULES)
    assert _stored()["location_rules"] == _RULES


def test_service_put_legacy_profile_fields_do_not_reach_shared_rules(data_dir):
    """A profile sent with the flat locations/remote_model never reaches the shared set."""
    _seed_shared(profiles=[{**_PROFILE, "locations": ["Berlin"], "remote_model": "hybrid"}])
    assert _stored()["location_rules"] == []


@pytest.mark.parametrize("key, value", [
    ("location_rules", _OTHER_RULES),
    ("accepted_role_types", ["data"]),
    ("rejected_role_types", ["manager"]),
])
def test_service_partial_update_replaces_only_the_sent_shared_key(data_dir, key, value):
    """A body carrying one shared key replaces it and leaves the other two and the profiles."""
    _seed_full_shared()
    before = _stored()
    _seed_shared(**{key: value})
    after = _stored()
    assert after[key] == value
    for other in ("location_rules", "accepted_role_types", "rejected_role_types"):
        if other != key:
            assert after[other] == before[other]
    assert after["profiles"] == before["profiles"]


def test_service_profiles_only_update_leaves_shared_keys_unchanged(data_dir):
    """A body carrying only profiles never re-derives the shared set from them."""
    _seed_full_shared()
    before = _stored()
    _seed_shared(profiles=[{**_PROFILE, "name": "q"}])
    after = _stored()
    for key in ("location_rules", "accepted_role_types", "rejected_role_types"):
        assert after[key] == before[key]
    assert [p["name"] for p in after["profiles"]] == ["q"]


def test_service_profile_own_criteria_do_not_leak_into_shared(data_dir):
    """A sent profile carrying differing location_rules and role types leaves the shared set alone."""
    _seed_full_shared()
    before = _stored()
    _seed_shared(profiles=[{
        **_PROFILE,
        "location_rules": _OTHER_RULES,
        "accepted_role_types": ["data"],
        "rejected_role_types": ["manager"],
    }])
    after = _stored()
    for key in ("location_rules", "accepted_role_types", "rejected_role_types"):
        assert after[key] == before[key]


def test_build_agent_config_composes_from_shared_for_profiles_with_empty_fields(data_dir):
    """Queries and direct boards reflect the shared rules for every profile."""
    from truthcv.services.agent_config import build_agent_config

    _seed_shared(
        profiles=[_PROFILE],
        location_rules=_OTHER_RULES,
        job_boards=[{"source": "custom-direct.example.com", "mode": "direct"}],
    )
    data = build_agent_config(include_feed=False)
    assert data["location_rules"] == _OTHER_RULES
    assert any("Lisbon" in unquote_plus(q["query"]) for q in data["search_queries"])
    entry = data["direct_boards"][0]["profiles"][0]
    assert entry["locations"] == ["Lisbon"]
    assert entry["location_rules"] == _OTHER_RULES


def test_run_coverage_expected_counts_follow_composed_shared_queries(data_dir):
    """The run-coverage expectation equals the counts composed from the shared criteria."""
    from truthcv.domain.agentconfig import store
    from truthcv.domain.agentconfig.dorks import compose_direct_boards, compose_queries
    from truthcv.services.runs import _expected_counts

    _seed_shared(
        profiles=[_PROFILE],
        location_rules=[
            {"areas": ["Berlin"], "work_modes": ["hybrid"]},
            {"areas": ["Lisbon"], "work_modes": ["on_site"]},
        ],
    )
    cfg = store.load()
    searched = cfg.searched_boards()
    shared = cfg.shared_criteria
    assert _expected_counts() == {
        "direct": len(compose_direct_boards(cfg.profiles, searched, shared=shared)),
        "dork": len(compose_queries(cfg.profiles, cfg.dork_recency, searched, shared=shared)),
    }
    assert _expected_counts()["dork"] > 0
