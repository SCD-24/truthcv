"""Unit tests for declarative custom job-board API / RSS recipes and SSRF guards."""

from __future__ import annotations

from datetime import datetime, timezone

import httpx
import pytest
import respx

from truthcv.domain.agentconfig.store import JobProfile
from truthcv.domain.agentconfig.workmode import SharedCriteria
from truthcv.domain.jobfeeds.api_spec import (
    BoardApiSpec,
    FieldMapping,
    PaginationSpec,
    api_spec_error,
    assert_public_url,
    extract_path,
    render_url_template,
    safe_request,
)
from truthcv.domain.jobfeeds.custom_api import fetch_custom_board, probe_api_spec

PUBLIC_RESOLVER = lambda host, port: ["93.184.216.34"]  # noqa: E731


def _profile(name: str = "Data", keywords: list[str] | None = None, lang: str | None = "English") -> JobProfile:
    return JobProfile(
        name=name,
        enabled=True,
        keywords=keywords or ["Data Engineer", "Python"],
        title_keywords=keywords or ["Data Engineer"],
        working_language=lang,
    )


# ---------------------------------------------------------------------------
# api_spec validation & SSRF protection
# ---------------------------------------------------------------------------


def test_api_spec_validation_accepts_valid_json_and_rss_specs():
    json_spec = BoardApiSpec(
        format="json",
        method="GET",
        url="https://api.example.com/jobs",
        query_params={"q": "{keywords}", "loc": "{location}"},
        headers={"Accept": "application/json", "X-Client": "web"},
        items_path="data.jobs",
        pagination=PaginationSpec(type="page", param="page", start=1, step=1, max_pages=2),
        fields=FieldMapping(title="title", url="url", company="company.name"),
    )
    assert api_spec_error(json_spec) is None

    rss_spec = BoardApiSpec(
        format="rss",
        method="GET",
        url="https://jobs.example.com/rss.xml",
    )
    assert api_spec_error(rss_spec) is None


@pytest.mark.parametrize(
    "bad_raw, expected",
    [
        ({"format": "xml", "url": "https://a.example/feed"}, "format"),
        ({"format": "rss", "method": "POST", "url": "https://a.example/feed"}, "GET for rss"),
        ({"format": "json", "url": "http://a.example/api", "fields": {"title": "t", "url": "u"}}, "https://"),
        ({"format": "json", "url": "https://localhost/api", "fields": {"title": "t", "url": "u"}}, "public internet"),
        ({"format": "json", "url": "https://127.0.0.1/api", "fields": {"title": "t", "url": "u"}}, "private or loopback"),
        ({"format": "json", "url": "https://a.example:8443/api", "fields": {"title": "t", "url": "u"}}, "port 443"),
        ({"format": "json", "url": "https://user:pw@a.example/api", "fields": {"title": "t", "url": "u"}}, "credentials"),
        (
            {"format": "json", "url": "https://a.example/api", "headers": {"Cookie": "sid=1"}, "fields": {"title": "t", "url": "u"}},
            "Cookie",
        ),
        (
            {"format": "json", "url": "https://a.example/api", "headers": {"Authorization": "Bearer x"}, "fields": {"title": "t", "url": "u"}},
            "Authorization",
        ),
        (
            {"format": "json", "url": "https://a.example/api?x={evil}", "fields": {"title": "t", "url": "u"}},
            "unknown placeholder",
        ),
        (
            {"format": "json", "url": "https://a.example/api", "pagination": {"type": "page", "max_pages": 9}, "fields": {"title": "t", "url": "u"}},
            "max_pages",
        ),
        ({"format": "json", "url": "https://a.example/api", "fields": {"title": "t"}}, "url_template is required"),
    ],
)
def test_api_spec_validation_rejects_unsafe_or_malformed_specs(bad_raw, expected):
    err = api_spec_error(bad_raw)
    assert err is not None and expected in err


@pytest.mark.parametrize(
    "ip",
    ["127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fe80::1"],
)
def test_assert_public_url_blocks_non_public_resolved_ips(ip):
    with pytest.raises(ValueError, match="non-public IP"):
        assert_public_url("https://jobs.example.com/api", resolve_host=lambda h, p: [ip])


def test_safe_request_blocks_ssrf_redirect_and_oversized_response():
    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://public.example.com/start").mock(
            return_value=httpx.Response(302, headers={"Location": "https://metadata.example.com/latest"})
        )
        mock.get("https://public.example.com/huge").mock(
            return_value=httpx.Response(200, content=b"x" * 2048)
        )

        def resolver(host: str, _port: int) -> list[str]:
            return ["169.254.169.254"] if host == "metadata.example.com" else ["93.184.216.34"]

        with httpx.Client() as client:
            with pytest.raises(ValueError, match="non-public IP"):
                safe_request(client, "GET", "https://public.example.com/start", resolve_host=resolver)

            with pytest.raises(ValueError, match="byte limit"):
                safe_request(client, "GET", "https://public.example.com/huge", max_bytes=1024, resolve_host=resolver)


def test_extract_path_and_render_url_template():
    row = {"company": {"name": "Acme"}, "slug": "senior-de-123", "tags": ["python", "sql"]}
    assert extract_path(row, "company.name") == "Acme"
    assert extract_path(row, "tags.1") == "sql"
    assert extract_path(row, "missing.key") is None
    assert render_url_template("https://board.example.com/jobs/{slug}", row) == "https://board.example.com/jobs/senior-de-123"
    assert render_url_template("https://board.example.com/jobs/{missing}", row) == ""


# ---------------------------------------------------------------------------
# custom_api fetcher & live tester
# ---------------------------------------------------------------------------


def test_fetch_custom_board_unparameterized_json_filters_by_keyword_language_and_age():
    now = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
    spec = BoardApiSpec(
        format="json",
        method="GET",
        url="https://germantechjobs.example/api/jobsLight",
        items_path="",
        fields=FieldMapping(
            title="name",
            url_template="https://germantechjobs.example/jobs/{jobUrl}",
            company="company",
            location="actualCity",
            posted_at="activeFrom",
            language="language",
        ),
    )
    payload = [
        # Match: English + Data Engineer + recent
        {
            "name": "Senior Data Engineer",
            "company": "GoodCo",
            "jobUrl": "GoodCo-Senior-Data-Engineer",
            "actualCity": "Berlin",
            "activeFrom": "2026-12-19T10:00:00Z",
            "language": "English",
        },
        # Drop: German language when profile wants English
        {
            "name": "Data Engineer (m/w/d)",
            "company": "DeutschCo",
            "jobUrl": "DeutschCo-DE",
            "actualCity": "Munich",
            "activeFrom": "2026-12-19T10:00:00Z",
            "language": "German",
        },
        # Drop: Rejected role type (Intern)
        {
            "name": "Data Engineer Intern",
            "company": "InternCo",
            "jobUrl": "InternCo-DE",
            "actualCity": "Berlin",
            "activeFrom": "2026-12-19T10:00:00Z",
            "language": "English",
        },
        # Drop: Too old
        {
            "name": "Staff Data Engineer",
            "company": "OldCo",
            "jobUrl": "OldCo-DE",
            "actualCity": "Berlin",
            "activeFrom": "2026-10-01T10:00:00Z",
            "language": "English",
        },
        # Drop: Doesn't match keyword
        {
            "name": "Frontend Designer",
            "company": "DesignCo",
            "jobUrl": "DesignCo-FE",
            "actualCity": "Berlin",
            "activeFrom": "2026-12-19T10:00:00Z",
            "language": "English",
        },
    ]

    with respx.mock:
        respx.get("https://germantechjobs.example/api/jobsLight").mock(
            return_value=httpx.Response(200, json=payload)
        )
        result = fetch_custom_board(
            "germantechjobs.example",
            spec,
            [_profile("Data", ["Data Engineer"], lang="English")],
            max_posting_age_days=14,
            now=now,
            shared=SharedCriteria(rejected_role_types=["intern"]),
            resolve_host=PUBLIC_RESOLVER,
        )

    assert result.error == ""
    assert len(result.postings) == 1
    p = result.postings[0]
    assert p.title == "Senior Data Engineer"
    assert p.company == "GoodCo"
    assert p.url == "https://germantechjobs.example/jobs/GoodCo-Senior-Data-Engineer"
    assert p.posted_at == "2026-12-19"


def test_fetch_custom_board_parameterized_paginated_json_with_description():
    spec = BoardApiSpec(
        format="json",
        method="GET",
        url="https://nomado.example/api/jobs",
        query_params={"q": "{keywords}"},
        items_path="jobs",
        pagination=PaginationSpec(type="page", param="page", start=1, step=1, max_pages=2),
        fields=FieldMapping(
            title="title",
            url="url",
            company="company",
            posted_at="publishedAt",
            description="description",
        ),
    )
    long_desc = "<p>Build distributed Python &amp; Spark pipelines for European analytics teams.</p>" * 12

    with respx.mock:
        respx.get("https://nomado.example/api/jobs", params={"q": "Data Engineer", "page": "1"}).mock(
            return_value=httpx.Response(
                200,
                json={
                    "jobs": [
                        {
                            "title": "Senior Data Engineer",
                            "company": "NomadCo",
                            "url": "https://nomado.example/jobs/1",
                            "publishedAt": "2026-12-19T08:00:00Z",
                            "description": long_desc,
                        }
                    ]
                },
            )
        )
        respx.get("https://nomado.example/api/jobs", params={"q": "Data Engineer", "page": "2"}).mock(
            return_value=httpx.Response(
                200,
                json={
                    "jobs": [
                        {
                            "title": "Analytics Engineer",
                            "company": "NomadCo2",
                            "url": "https://nomado.example/jobs/2",
                            "publishedAt": "2026-12-19T09:00:00Z",
                            "description": "<p>Short</p>",
                        }
                    ]
                },
            )
        )
        result = fetch_custom_board(
            "https://nomado.example",
            spec,
            [_profile("Data", ["Data Engineer"])],
            shared=SharedCriteria(),
            resolve_host=PUBLIC_RESOLVER,
        )

    assert result.error == ""
    assert [p.url for p in result.postings] == [
        "https://nomado.example/jobs/1",
        "https://nomado.example/jobs/2",
    ]
    assert "<p>" not in result.postings[0].description
    assert "Build distributed Python & Spark pipelines" in result.postings[0].description


def test_fetch_custom_board_rss_and_atom_feeds():
    rss_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Startup Jobs</title>
      <item>
        <title>Senior Data Engineer at Rocket</title>
        <link>https://startupjobs.example/jobs/abc-123</link>
        <pubDate>Sat, 19 Dec 2026 10:00:00 +0000</pubDate>
        <description><![CDATA[<p>Work on ETL and warehouse platforms.</p>]]></description>
      </item>
      <item>
        <title>Office Manager</title>
        <link>https://startupjobs.example/jobs/def-456</link>
        <pubDate>Sat, 19 Dec 2026 10:00:00 +0000</pubDate>
      </item>
    </channel></rss>"""

    spec = BoardApiSpec(format="rss", method="GET", url="https://startupjobs.example/jobs.rss")
    with respx.mock:
        respx.get("https://startupjobs.example/jobs.rss").mock(
            return_value=httpx.Response(200, text=rss_xml, headers={"content-type": "application/rss+xml"})
        )
        result = fetch_custom_board(
            "https://startupjobs.example",
            spec,
            [_profile("Data", ["Data Engineer"])],
            shared=SharedCriteria(),
            resolve_host=PUBLIC_RESOLVER,
        )

    assert result.error == ""
    assert len(result.postings) == 1
    assert result.postings[0].url == "https://startupjobs.example/jobs/abc-123"
    assert result.postings[0].posted_at == "2026-12-19"
    assert "ETL and warehouse" in result.postings[0].description


def test_test_api_spec_detects_cloudflare_and_returns_live_samples():
    spec = BoardApiSpec(
        format="json",
        method="GET",
        url="https://cf.example/api/jobs",
        fields=FieldMapping(title="title", url="url"),
    )
    with respx.mock:
        respx.get("https://cf.example/api/jobs").mock(
            return_value=httpx.Response(
                403,
                headers={"cf-mitigated": "challenge", "server": "cloudflare"},
                text="<html><title>Just a moment...</title></html>",
            )
        )
        out = probe_api_spec(spec, resolve_host=PUBLIC_RESOLVER)

    assert out["ok"] is False
    assert out["waf_detected"] == "cloudflare"
    assert out["status_code"] == 403
    assert "cloudflare" in out["error"].lower()


# ---------------------------------------------------------------------------
# Config integration, dork exclusion, and automatic fallback to direct mode
# ---------------------------------------------------------------------------


def test_custom_api_board_round_trips_skips_dorks_and_falls_back_on_failure(data_dir, monkeypatch):
    from fastapi.testclient import TestClient

    from truthcv.adapters.http.main import app
    from truthcv.domain.agentconfig import dorks, store as cfg_store
    from truthcv.domain.jobfeeds import api_spec as api_spec_mod
    from truthcv.services import agent_config as agent_config_svc

    monkeypatch.setattr(api_spec_mod, "_default_resolve_host", PUBLIC_RESOLVER)

    valid_spec = {
        "format": "json",
        "method": "GET",
        "url": "https://nomado.example/api/jobs",
        "itemsPath": "jobs",
        "fields": {"title": "title", "url": "url", "company": "company", "description": "description"},
        "fallbackToDirect": True,
    }
    failing_spec = {
        "format": "json",
        "method": "GET",
        "url": "https://cf-board.example/api/jobs",
        "itemsPath": "jobs",
        "fields": {"title": "title", "url": "url"},
        "fallbackToDirect": True,
    }

    client = TestClient(app)

    # 1. Invalid apiSpec (Cookie header) is rejected with 422 on PUT /api/agent/config.
    bad = client.put(
        "/api/agent/config",
        json={
            "jobBoards": [
                {
                    "source": "https://bad.example",
                    "mode": "api",
                    "apiSpec": {
                        "format": "json",
                        "url": "https://bad.example/api",
                        "headers": {"Cookie": "session=abc"},
                        "fields": {"title": "t", "url": "u"},
                    },
                }
            ]
        },
    )
    assert bad.status_code == 422

    # 2. Save valid API boards + profile via PUT /api/agent/config.
    ok = client.put(
        "/api/agent/config",
        json={
            "profiles": [{"name": "Data", "enabled": True, "keywords": ["Data Engineer"], "titleKeywords": ["Data Engineer"]}],
            "jobBoards": [
                {"source": "ashby", "enabled": False},
                {"source": "greenhouse", "enabled": False},
                {"source": "lever", "enabled": False},
                {"source": "workday", "enabled": False},
                {"source": "arbeitnow", "enabled": False},
                {"source": "https://nomado.example", "mode": "api", "apiSpec": valid_spec},
                {"source": "https://cf-board.example", "mode": "api", "apiSpec": failing_spec},
                # mode=api without apiSpec resolves safely to direct
                {"source": "https://no-spec.example", "mode": "api"},
            ],
        },
    )
    assert ok.status_code == 200
    saved_boards = {b["source"]: b for b in ok.json()["jobBoards"]}
    assert saved_boards["https://nomado.example"]["mode"] == "api"
    assert saved_boards["https://nomado.example"]["apiSpec"]["url"] == "https://nomado.example/api/jobs"
    assert saved_boards["https://no-spec.example"]["mode"] == "direct"

    # 3. API-mode boards never emit Google dorks.
    cfg = cfg_store.load()
    queries = dorks.compose_queries(cfg.profiles, cfg.dork_recency, cfg.searched_boards(), shared=cfg.shared_criteria)
    assert all("nomado.example" not in q["url"] and "cf-board.example" not in q["url"] for q in queries)

    # 4. include_feed=True pulls nomado.example via API and falls back cf-board.example to directBoards.
    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://nomado.example/api/jobs").mock(
            return_value=httpx.Response(
                200,
                json={
                    "jobs": [
                        {
                            "title": "Senior Data Engineer",
                            "company": "NomadCo",
                            "url": "https://nomado.example/jobs/99",
                            "description": "Full text description " * 30,
                        }
                    ]
                },
            )
        )
        mock.get("https://cf-board.example/api/jobs").mock(
            return_value=httpx.Response(403, headers={"cf-mitigated": "challenge"}, text="Just a moment...")
        )
        built = agent_config_svc.build_agent_config(include_feed=True)

    assert len(built["feed_postings"]) == 1
    assert built["feed_postings"][0]["url"] == "https://nomado.example/jobs/99"
    assert len(built["feed_postings"][0]["description"]) >= 400
    assert "cloudflare" in built["feed_error"].lower()
    direct_urls = {d["url"] for d in built["direct_boards"]}
    assert "https://cf-board.example" in direct_urls
    assert "https://nomado.example" not in direct_urls

