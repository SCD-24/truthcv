"""Guard + behaviour tests for the scoped external-agent MCP endpoint
(/mcp/applications, truthcv/adapters/http/applications_mcp.py).

Follows tests/test_diagnostics_mcp.py's pattern:
- 404 auth-gate tests use a bare TestClient(app) (no lifespan, so the
  single-entry StreamableHTTPSessionManager in tests/test_mcp_transport.py
  is never entered twice in the same process).
- Tool-dispatch tests invoke `_handle_apps_list_tools` and
  `_handle_apps_call_tool` directly on an event loop.
"""

from __future__ import annotations

import asyncio
import json
import re

from fastapi.testclient import TestClient

from truthcv.adapters.http.applications_mcp import (
    _APPS_TOOL_REGISTRY,
    _handle_apps_call_tool,
    _handle_apps_list_tools,
)
from truthcv.adapters.http.main import app
import truthcv.domain.applications.store as app_store


class _ToolCallParams:
    def __init__(self, name: str, arguments: dict | None = None):
        self.name = name
        self.arguments = arguments or {}


def _run_sync(coro):
    return asyncio.run(coro)


def _rpc(client: TestClient, method: str, params: dict | None = None, headers: dict | None = None):
    return client.post(
        "/mcp/applications",
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
        headers=headers or {},
    )


def _call_tool(name: str, arguments: dict | None = None):
    return _run_sync(_handle_apps_call_tool(None, _ToolCallParams(name, arguments)))


# --- Auth 404 gate -------------------------------------------------------------


def test_no_authorization_header_is_404(data_dir, monkeypatch):
    monkeypatch.setenv("APPLICATIONS_MCP_TOKEN", "correct-token")
    client = TestClient(app)
    assert _rpc(client, "tools/list").status_code == 404


def test_wrong_token_is_404(data_dir, monkeypatch):
    monkeypatch.setenv("APPLICATIONS_MCP_TOKEN", "correct-token")
    client = TestClient(app)
    r = _rpc(client, "tools/list", headers={"Authorization": "Bearer wrong-token"})
    assert r.status_code == 404


def test_diagnostics_token_does_not_unlock_applications_endpoint(data_dir, monkeypatch):
    monkeypatch.setenv("DIAGNOSTICS_MCP_TOKEN", "diag-secret")
    monkeypatch.setenv("APPLICATIONS_MCP_TOKEN", "apps-secret")
    client = TestClient(app)
    r = _rpc(client, "tools/list", headers={"Authorization": "Bearer diag-secret"})
    assert r.status_code == 404


def test_unset_token_env_is_404_even_with_bearer_header(data_dir, monkeypatch):
    monkeypatch.delenv("APPLICATIONS_MCP_TOKEN", raising=False)
    client = TestClient(app)
    assert _rpc(client, "tools/list", headers={"Authorization": "Bearer anything"}).status_code == 404
    assert _rpc(client, "tools/list", headers={"Authorization": "Bearer "}).status_code == 404


def test_correct_token_passes_auth_gate(data_dir, monkeypatch):
    monkeypatch.setenv("APPLICATIONS_MCP_TOKEN", "correct-token")
    client = TestClient(app, raise_server_exceptions=False)
    r = _rpc(client, "tools/list", headers={"Authorization": "Bearer correct-token"})
    assert r.status_code != 404


# --- Scoped tool surface & guardrails ------------------------------------------


def test_tools_list_exposes_only_the_four_scoped_tools():
    res = _run_sync(_handle_apps_list_tools(None, None))
    names = {t.name for t in res.tools}
    assert names == {
        "record_application",
        "check_cooldown",
        "list_applications",
        "get_application",
    }
    assert set(_APPS_TOOL_REGISTRY) == names

    forbidden_param = re.compile(
        r"approv|confirm_inference|accept_unverifiable|^screening_id$|^run_id$",
        re.IGNORECASE,
    )
    for tool in res.tools:
        props = (tool.input_schema or {}).get("properties", {})
        bad = [p for p in props if forbidden_param.search(p)]
        assert not bad, f"{tool.name} exposes forbidden param(s): {bad}"


def test_unknown_tool_returns_error(data_dir):
    res = _call_tool("start_run", {})
    assert res.is_error is True
    assert "Unknown tool" in res.content[0].text


# --- record_application + dedupe + companion tools -----------------------------


def test_record_application_creates_row_with_evidence_and_agent_tag(data_dir):
    res = _call_tool(
        "record_application",
        {
            "company": "Acme Corp",
            "role": "Senior Data Engineer",
            "application_url": "https://jobs.acme.example/roles/123",
            "applied_date": "2027-01-01",
            "status": "Applied",
            "ats": "Greenhouse",
            "agent_name": "openclaw",
            "notes": "Submitted via external agent",
            "fields_submitted": [{"label": "Name", "value": "Jane Doe", "source": "truth"}],
            "confirmation": json.dumps({"text": "Thank you for applying", "confirmed_at": "2027-01-01T12:00:00Z"}),
            "attachments": [{"kind": "cv", "path": "/tmp/secret/cv.pdf"}],
        },
    )
    assert not res.is_error
    payload = json.loads(res.content[0].text)
    assert payload["created"] is True
    assert payload["company"] == "Acme Corp"
    assert payload["role"] == "Senior Data Engineer"
    assert payload["application_date"] == "2027-01-01"
    assert payload["submitted"] is True
    assert payload["capture_method"] == "mcp:openclaw"
    assert payload["confirmation"]["text"] == "Thank you for applying"
    assert len(payload["fields_submitted"]) == 1

    # Companion tools immediately see the recorded application.
    cd = json.loads(_call_tool("check_cooldown", {"company": "Acme Corp"}).content[0].text)
    assert cd["in_cooldown"] is True

    listed = json.loads(_call_tool("list_applications", {"q": "acme"}).content[0].text)
    assert listed["total"] == 1
    assert listed["applications"][0]["id"] == payload["id"]

    fetched = json.loads(_call_tool("get_application", {"application_id": payload["id"]}).content[0].text)
    assert fetched["id"] == payload["id"]
    assert fetched["attachments"] == [{"kind": "cv", "name": "cv.pdf"}]


def test_record_application_deduplicates_by_canonical_url_and_patches_on_retry(data_dir):
    first = json.loads(
        _call_tool(
            "record_application",
            {
                "company": "Acme Corp",
                "role": "Data Engineer",
                "application_url": "https://jobs.acme.example/roles/42/apply?utm_source=agent",
            },
        ).content[0].text
    )
    assert first["created"] is True
    assert first["capture_method"] == "mcp:external"

    retry = json.loads(
        _call_tool(
            "record_application",
            {
                "company": "Acme Corp",
                "role": "Data Engineer",
                "application_url": "https://JOBS.acme.example/roles/42/",
                "notes": "Confirmation email received",
            },
        ).content[0].text
    )
    assert retry["created"] is False
    assert retry["id"] == first["id"]
    assert retry["notes"] == "Confirmation email received"
    assert len(app_store.load_all()) == 1


def test_record_application_keeps_distinct_job_query_params_separate(data_dir):
    r1 = json.loads(
        _call_tool(
            "record_application",
            {
                "company": "Upsun",
                "role": "Data Engineer",
                "application_url": "https://upsun.com/job/?gh_jid=111",
            },
        ).content[0].text
    )
    r2 = json.loads(
        _call_tool(
            "record_application",
            {
                "company": "Upsun",
                "role": "AI Engineer",
                "application_url": "https://upsun.com/job/?gh_jid=222",
            },
        ).content[0].text
    )
    assert r1["created"] is True
    assert r2["created"] is True
    assert r1["id"] != r2["id"]
    assert len(app_store.load_all()) == 2


def test_record_application_rejects_invalid_inputs_without_creating_rows(data_dir):
    assert _call_tool("record_application", {"company": "  ", "role": "Engineer"}).is_error is True
    assert _call_tool("record_application", {"company": "Acme", "role": ""}).is_error is True
    assert (
        _call_tool(
            "record_application",
            {"company": "Acme", "role": "Engineer", "application_url": "not-a-url"},
        ).is_error
        is True
    )
    assert (
        _call_tool(
            "record_application",
            {"company": "Acme", "role": "Engineer", "confirmation": "{bad json"},
        ).is_error
        is True
    )
    assert app_store.load_all() == []
