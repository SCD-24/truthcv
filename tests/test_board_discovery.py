"""Tests for two-tier custom job-board API & RSS discovery and HTTP routes."""

from __future__ import annotations

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from truthcv.adapters.http.main import app
from truthcv.domain.jobfeeds import api_spec as api_spec_mod
from truthcv.services import board_discovery
from truthcv.services.errors import BadRequest

PUBLIC_RESOLVER = lambda host, port: ["93.184.216.34"]  # noqa: E731


class _ScriptedProvider:
    def __init__(self, replies: list[dict]):
        self._replies = list(replies)
        self.calls: list[str] = []

    def extract_json(self, system: str, messages: list[dict], schema: dict) -> dict:
        self.calls.append(messages[-1]["content"])
        return self._replies.pop(0)


def test_tier1_discovers_rss_feed_without_llm():
    html = """<html><head>
      <link rel="alternate" type="application/rss+xml" href="/jobs.rss" />
    </head><body><h1>Startup Jobs</h1></body></html>"""
    rss = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Jobs</title>
      <item>
        <title>Senior Data Engineer</title>
        <link>https://startup.example/jobs/123</link>
        <pubDate>Sat, 19 Dec 2026 10:00:00 +0000</pubDate>
      </item>
    </channel></rss>"""

    llm_called = False

    def fail_if_llm_called():
        nonlocal llm_called
        llm_called = True
        raise AssertionError("RSS discovery should not need an LLM")

    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://startup.example/jobs.rss").mock(
            return_value=httpx.Response(200, text=rss, headers={"content-type": "application/rss+xml"})
        )
        mock.get(url__regex=r"^https://startup\.example/api/.*|^https://startup\.example/jobs\.json$").mock(
            return_value=httpx.Response(404, text="not found")
        )
        mock.get("https://startup.example/").mock(return_value=httpx.Response(200, text=html))
        out = board_discovery.discover_board_api(
            "https://startup.example/",
            resolve_host=PUBLIC_RESOLVER,
            provider_factory=fail_if_llm_called,
            allow_browser_probe=False,
        )

    assert not llm_called
    assert out["status"] == "discovered"
    assert out["recommended_mode"] == "api"
    assert out["discovery_tier"] == "http_rss"
    assert out["spec"]["format"] == "rss"
    assert out["spec"]["url"] == "https://startup.example/jobs.rss"
    assert out["total_found"] == 1
    assert out["sample_postings"][0]["title"] == "Senior Data Engineer"


def test_tier1_discovers_json_api_with_llm_verification_retry():
    html = "<html><body><div id='root'></div></body></html>"
    jobs_payload = {
        "jobs": [
            {
                "name": "Staff AI Engineer",
                "org": "DeepCo",
                "slug": "staff-ai-42",
                "publishedAt": "2026-12-19T12:00:00Z",
                "description": "Build autonomous agents in Python. " * 20,
            }
        ]
    }
    # First LLM guess uses wrong field name -> live probe returns 0 items -> retry fixes it!
    provider = _ScriptedProvider([
        {"items_path": "jobs", "fields": {"title": "wrong_title", "url": "wrong_url"}},
        {
            "items_path": "jobs",
            "fields": {
                "title": "name",
                "url": "",
                "url_template": "https://board.example/jobs/{slug}",
                "company": "org",
                "posted_at": "publishedAt",
                "description": "description",
            },
        },
    ])

    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://board.example/api/jobs").mock(return_value=httpx.Response(200, json=jobs_payload))
        mock.get("https://board.example/").mock(return_value=httpx.Response(200, text=html))
        out = board_discovery.discover_board_api(
            "https://board.example/",
            resolve_host=PUBLIC_RESOLVER,
            provider_factory=lambda: provider,
            allow_browser_probe=False,
        )

    assert len(provider.calls) == 2
    assert "failed live verification" in provider.calls[1]
    assert out["status"] == "discovered"
    assert out["discovery_tier"] == "http_json"
    assert out["spec"]["fields"]["url_template"] == "https://board.example/jobs/{slug}"
    assert out["sample_postings"][0]["url"] == "https://board.example/jobs/staff-ai-42"
    assert out["sample_postings"][0]["has_description"] is True


def test_tier1_detects_cloudflare_and_recommends_direct_mode():
    browser_called = False

    def fake_browser(_url: str) -> list[str]:
        nonlocal browser_called
        browser_called = True
        return []

    with respx.mock:
        respx.get("https://cf-board.example").mock(
            return_value=httpx.Response(
                403,
                headers={"cf-mitigated": "challenge", "server": "cloudflare"},
                text="<html><title>Just a moment...</title></html>",
            )
        )
        out = board_discovery.discover_board_api(
            "https://cf-board.example",
            resolve_host=PUBLIC_RESOLVER,
            browser_capture=fake_browser,
        )

    assert not browser_called
    assert out["status"] == "cloudflare_blocked"
    assert out["recommended_mode"] == "direct"
    assert out["spec"] is None


def test_tier2_browser_xhr_capture_discovers_nonstandard_json_endpoint():
    html = "<html><body><div id='spa'></div></body></html>"
    xhr_payload = {
        "results": [
            {"title": "Climate Data Engineer", "company": {"name": "EcoTech"}, "url": "https://climate.example/roles/77"}
        ]
    }
    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://climate.example/").mock(return_value=httpx.Response(200, text=html))
        mock.get(url__regex=r"^https://climate\.example/(api/|jobs\.json|rss|jobs\.rss|feed).*").mock(
            return_value=httpx.Response(404, text="not found")
        )
        mock.get("https://api.climate.example/v3/vacancies").mock(
            return_value=httpx.Response(200, json=xhr_payload)
        )
        out = board_discovery.discover_board_api(
            "https://climate.example/",
            resolve_host=PUBLIC_RESOLVER,
            provider_factory=None,
            interlock_check=lambda: None,
            browser_capture=lambda _u: ["https://api.climate.example/v3/vacancies"],
        )

    assert out["status"] == "discovered"
    assert out["discovery_tier"] == "browser_xhr"
    assert out["spec"]["url"] == "https://api.climate.example/v3/vacancies"
    assert out["sample_postings"][0]["title"] == "Climate Data Engineer"
    assert out["sample_postings"][0]["company"] == "EcoTech"


def test_tier2_respects_browser_interlock_when_busy():
    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://spa.example/").mock(return_value=httpx.Response(200, text="<html></html>"))
        mock.get(url__regex=r"^https://spa\.example/.+").mock(return_value=httpx.Response(404, text=""))
        out = board_discovery.discover_board_api(
            "https://spa.example/",
            resolve_host=PUBLIC_RESOLVER,
            interlock_check=lambda: "An agent run is currently active",
        )

    assert out["status"] == "browser_busy"
    assert out["recommended_mode"] == "direct"
    assert "agent run" in out["note"].lower()


def test_discover_rejects_private_ip_ssrf():
    with pytest.raises(BadRequest, match="non-public IP|public internet"):
        board_discovery.discover_board_api("https://127.0.0.1/jobs", resolve_host=lambda h, p: ["127.0.0.1"])


def test_http_routes_discover_and_test_api(monkeypatch):
    monkeypatch.setattr(api_spec_mod, "_default_resolve_host", PUBLIC_RESOLVER)
    rss = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Feed</title>
      <item><title>AI Engineer</title><link>https://jobs.example/job/1</link></item>
    </channel></rss>"""

    client = TestClient(app)
    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://jobs.example/rss.xml").mock(
            return_value=httpx.Response(200, text=rss, headers={"content-type": "application/rss+xml"})
        )
        mock.get(url__regex=r"^https://jobs\.example/(api/|jobs\.json).*").mock(
            return_value=httpx.Response(404, text="")
        )
        mock.get("https://jobs.example/").mock(
            return_value=httpx.Response(200, text='<link rel="alternate" type="application/rss+xml" href="/rss.xml">')
        )

        r1 = client.post("/api/job-boards/discover-api", json={"url": "https://jobs.example/", "allowBrowserProbe": False})
        assert r1.status_code == 200
        body = r1.json()
        assert body["status"] == "discovered"
        assert body["spec"]["url"] == "https://jobs.example/rss.xml"

        r2 = client.post("/api/job-boards/test-api", json={"spec": body["spec"]})
        assert r2.status_code == 200
        t = r2.json()
        assert t["ok"] is True
        assert t["totalFound"] == 1
        assert t["samplePostings"][0]["title"] == "AI Engineer"


def test_tier2_rejects_cmp_consent_and_footer_nav_false_positives():
    """CMP vendor lists and footer nav JSON must never be accepted as job feeds."""
    html = "<html><body><div id='spa'></div></body></html>"
    cmp_payload = {
        "vendors": [
            {
                "id": 1,
                "name": "Example AdTech",
                "policyUrl": "https://adtech.example/privacy",
                "purposes": [1, 2],
                "legIntPurposes": [7],
                "url": "https://adtech.example/privacy",
            }
        ]
    }
    footer_payload = {
        "links": [
            {"title": "Impressum", "url": "https://board.example/impressum"},
            {"title": "Datenschutz", "url": "https://board.example/datenschutz"},
        ]
    }
    real_jobs_payload = {
        "jobs": [
            {
                "title": "Senior Backend Engineer",
                "company": "Acme GmbH",
                "location": "Berlin",
                "url": "https://board.example/jobs/backend-1",
            }
        ]
    }

    with respx.mock(assert_all_called=False) as mock:
        mock.get("https://board.example/").mock(return_value=httpx.Response(200, text=html))
        mock.get(url__regex=r"^https://board\.example/(api/|jobs\.json|rss|jobs\.rss|feed).*").mock(
            return_value=httpx.Response(404, text="")
        )
        mock.get("https://v1.api.service.cmp.usercentrics.eu/latest/1/cmp/en/TCF/list").mock(
            return_value=httpx.Response(200, json=cmp_payload)
        )
        mock.get("https://cdn.cookie-script.com/iabtcf/2.3/vendor-list.json").mock(
            return_value=httpx.Response(200, json=cmp_payload)
        )
        mock.get("https://board.example/headerfooter/assets/footer.de.json").mock(
            return_value=httpx.Response(200, json=footer_payload)
        )
        # Even a non-noise URL serving a footer-shaped link list (no job fields) is rejected
        mock.get("https://board.example/cms/links.json").mock(
            return_value=httpx.Response(200, json=footer_payload)
        )
        mock.get("https://api.board.example/v2/vacancies").mock(
            return_value=httpx.Response(200, json=real_jobs_payload)
        )

        out = board_discovery.discover_board_api(
            "https://board.example/",
            resolve_host=PUBLIC_RESOLVER,
            provider_factory=None,
            interlock_check=lambda: None,
            browser_capture=lambda _u: [
                "https://v1.api.service.cmp.usercentrics.eu/latest/1/cmp/en/TCF/list",
                "https://cdn.cookie-script.com/iabtcf/2.3/vendor-list.json",
                "https://board.example/headerfooter/assets/footer.de.json",
                "https://board.example/cms/links.json",
                "https://api.board.example/v2/vacancies",
            ],
        )

    assert out["status"] == "discovered"
    assert out["discovery_tier"] == "browser_xhr"
    assert out["spec"]["url"] == "https://api.board.example/v2/vacancies"
    assert out["sample_postings"][0]["title"] == "Senior Backend Engineer"
