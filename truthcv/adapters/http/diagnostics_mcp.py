"""A second, bearer-token-authenticated, strictly read-only MCP endpoint.

This module owns its own tool registry (`_DIAG_TOOL_REGISTRY`) and its own
`mcp.server.Server`, deliberately separate from `truthcv.adapters.mcp.mcp_app`'s
`_TOOL_REGISTRY`: the operational /mcp surface can start runs, record
screenings and applications, and generate cover letters, and none of that
belongs on a surface a remote MCP client can reach with nothing but a bearer
token. Every tool registered here reads a store and returns a summary; none
of them write anything, and `get_status` never returns secret material —
only a boolean for whether secret encryption is available.

The ASGI app and session manager built here are wired into `truthcv.adapters.http.main`'s
route and lifespan; this module has no FastAPI route of its own.
"""

from __future__ import annotations

import asyncio
import hmac
import inspect
import json
import os
from datetime import datetime
from email.utils import parsedate_to_datetime

from mcp import types
from mcp.server import Server
from mcp.server.transport_security import TransportSecuritySettings

import truthcv.domain.applications.store as _applications_store
import truthcv.domain.gmailsync.store as _gmailsync_store
import truthcv.domain.runs.store as _runs_store
import truthcv.domain.screening.store as _screening_store
import truthcv.infra.secretstore as secretstore
from truthcv.infra.mcpschema import input_schema
from truthcv.adapters.http.agent_diagnostics import get_agent_status, get_run_events
from truthcv.adapters.http.agent_run_logs import get_run_logs
from truthcv.adapters.http.diagnostics_paging import (  # noqa: F401
    _DEFAULT_LIST_LIMIT,
    _MAX_LIST_LIMIT,
    _clamp_limit,
)
from truthcv.adapters.http.diagnostics_applications import (
    get_application,
    get_application_text,
    list_applications,
)
from truthcv.adapters.http.diagnostics_profile import get_truth, get_uploaded_cv
from truthcv.adapters.http.diagnostics_runs import get_run, list_runs
from truthcv.adapters.http.diagnostics_screenings import (
    get_screening,
    list_screenings,
    search_screening_text,
)


def get_status() -> dict:
    """Per-store record counts and whether secret encryption is available.

    Deliberately returns no secret material — not the encryption key, not
    any stored credential — only a boolean for whether ENCRYPTION_KEY is
    currently set and usable.
    """
    return {
        "runs": len(_runs_store.load_all()),
        "screenings": len(_screening_store.load_all()),
        "applications": len(_applications_store.load_all()),
        "encryption_available": secretstore.encryption_available(),
        "gmail_suggestions": len(_gmailsync_store.load_suggestions()),
        "gmail_last_synced_at": _gmailsync_store.load_sync_state().last_synced_at,
    }


def get_gmail_sync_status() -> dict:
    """A summary of Gmail response-sync state: no message ids, just counts.

    Returns `last_synced_at` (epoch seconds, 0 if never synced) and
    `processed_message_count` (the number of processed message ids recorded,
    not the id list itself — this stays a summary, not a dump of state).
    """
    state = _gmailsync_store.load_sync_state()
    return {
        "last_synced_at": state.last_synced_at,
        "processed_message_count": len(state.processed_message_ids),
    }


def _suggestion_timestamp(s) -> float:
    """Best-effort epoch seconds for a suggestion's `date` string.

    The stored value is the raw Gmail `Date` header (RFC 2822, e.g.
    "Mon, 3 Jun 2024 09:12:00 +0200"), which sorts by weekday name if
    compared lexicographically — so parse it. ISO-8601 is accepted as a
    fallback; anything unparseable sorts as 0 (oldest).
    """
    raw = (s.date or "").strip()
    if not raw:
        return 0.0
    try:
        return parsedate_to_datetime(raw).timestamp()
    except (TypeError, ValueError):
        pass
    try:
        return datetime.fromisoformat(raw).timestamp()
    except ValueError:
        return 0.0


def list_gmail_suggestions(limit: int = 0, offset: int = 0) -> dict:
    """A page of Gmail response-sync suggestions, newest-first by `date`.

    Ordering parses the stored Gmail `Date` header (see
    `_suggestion_timestamp`) rather than comparing strings. `limit` is
    clamped by `_clamp_limit` (default 20, cap 200; <=0 means the
    default). `offset` is applied before the limit. Each entry is the
    suggestion's own to_dict() — snippets are already short, so nothing is
    truncated further.
    """
    records = sorted(
        _gmailsync_store.load_suggestions(), key=_suggestion_timestamp, reverse=True
    )
    total = len(records)
    if offset > 0:
        records = records[offset:]
    records = records[:_clamp_limit(limit)]
    return {"total": total, "suggestions": [s.to_dict() for s in records]}


# Exactly sixteen read-only tools. Nothing here writes to a store, starts a
# run, or generates a document — this registry is deliberately smaller than
# truthcv.adapters.mcp.mcp_app._TOOL_REGISTRY, not a superset of it.
_DIAG_TOOL_REGISTRY = {
    "list_runs": (
        list_runs,
        "Lists run summaries (counters, item_error_count, coverage_counts), "
        "newest-started first. Read-only. "
        "limit defaults to 20, capped at 200; limit<=0 means the default.",
    ),
    "get_run": (
        get_run,
        "Returns bounded detail for one run by id, or {} if none exists. "
        "Read-only. item_errors and discovery_coverage are paged: "
        "errors_offset/errors_limit/coverage_offset/coverage_limit default 20, "
        "max 100, with next_offset (null at the end). The recovery instruction "
        "is shown once, not per error. coverage_status filters coverage by "
        "exact status. Fields are capped: error 500, coverage board/reason "
        "200, note 2000, stopped_reason 300 chars.",
    ),
    "list_screenings": (
        list_screenings,
        "Lists screening records, newest-created first, summarised with "
        "posting_text_length (no posting text). Read-only. Optional filters: "
        "url_contains and text_contains (case-insensitive substring of the "
        "URL / posting_text), screening_blocker, verdict, approval, run_id "
        "(exact); total is the filtered count. "
        "limit defaults to 20, capped at 200; limit<=0 means the default.",
    ),
    "get_screening": (
        get_screening,
        "Returns one screening by id (without posting_text) plus a page of "
        "its full stored posting_text, or {} if none exists. Read-only. "
        "limit defaults to 8000 chars, capped at 20000; limit<=0 means the "
        "default; negative offset is 0; next_offset is null at the end.",
    ),
    "search_screening_text": (
        search_screening_text,
        "Literal, case-insensitive search within a screening's posting_text; "
        "returns {} if the id is unknown. Read-only. context_chars defaults "
        "to 200, max 1000; max_matches defaults to 20, max 50; values <=0 "
        "mean the default; truncated is true if more matches exist.",
    ),
    "list_applications": (
        list_applications,
        "Lists tracked applications, newest-created first, summarised. "
        "Read-only. Optional q: case-insensitive substring search over "
        "company, website, application_url, notes, posting and role; total "
        "is the filtered count. limit defaults to 20, capped at 200; "
        "limit<=0 means the default.",
    ),
    "get_application": (
        get_application,
        "Returns one application by id, or {} if none exists. Read-only. "
        "The posting and CV/cover-letter sources are replaced by "
        "posting_length and source_length; read text with "
        "get_application_text.",
    ),
    "get_application_text": (
        get_application_text,
        "Returns a page of an application's text: kind is posting, cv or "
        "cover_letter; {} if the id is unknown. Read-only. limit defaults "
        "to 8000 chars, capped at 20000; limit<=0 means the default; "
        "negative offset is 0; next_offset is null at the end.",
    ),
    "get_status": (
        get_status,
        "Returns per-store record counts and whether secret encryption is "
        "available. Never returns secret material.",
    ),
    "get_gmail_sync_status": (
        get_gmail_sync_status,
        "Returns a summary of Gmail response-sync state: last_synced_at and "
        "processed_message_count. Never returns the message id list itself. "
        "Read-only.",
    ),
    "list_gmail_suggestions": (
        list_gmail_suggestions,
        "Lists Gmail response-sync suggestions, newest-first by date. "
        "Read-only. limit defaults to 20, capped at 200; limit<=0 means "
        "the default.",
    ),
    "get_agent_status": (
        get_agent_status,
        "Reads bounded supervisor status, including live run ownership. Read-only.",
    ),
    "get_run_events": (
        get_run_events,
        "Reads bounded metadata-only execution events for a stored run. Read-only. "
        "limit defaults to 50, maximum 200; before_sequence pages backward.",
    ),
    "get_run_logs": (
        get_run_logs,
        "Reads sanitized log excerpts for a stored run, never raw log text. Read-only. "
        "limit defaults to 50, maximum 200; before_offset pages backward.",
    ),
    "get_truth": (
        get_truth,
        "Returns the truth file (experiences, education, skills, hobbies, "
        "profile). Read-only. Optional section returns only that section; "
        "an unknown section is an error.",
    ),
    "get_uploaded_cv": (
        get_uploaded_cv,
        "Returns the uploaded CV's metadata (file name, extension, size) and "
        "a page of its extracted text, or {uploaded: false} if none. "
        "Read-only; never returns file bytes or paths. limit defaults to "
        "8000 chars, capped at 20000; limit<=0 means the default; negative "
        "offset is 0; next_offset is null at the end.",
    ),
}


# Build a second MCP Server app for the diagnostics streamable-HTTP JSON-RPC
# endpoint. Mirrors the construction of the operational server in
# truthcv/adapters/http/main.py: same transport security relaxation (this endpoint is reached
# over the compose network / a tunnel, not a browser, so the SDK's
# DNS-rebinding guard would otherwise 421 legitimate requests whose Host
# header isn't 127.0.0.1), same JSON-response, stateless-http streamable-HTTP
# app.
_diag_mcp_server = Server(name="truthcv-diagnostics")
_diag_mcp_http_app = _diag_mcp_server.streamable_http_app(
    # Must match the path this app is reached at — the /mcp/diagnostics route
    # in truthcv/adapters/http/main.py forwards the request scope verbatim, so scope["path"] is
    # still "/mcp/diagnostics".
    streamable_http_path="/mcp/diagnostics",
    transport_security=TransportSecuritySettings(
        enable_dns_rebinding_protection=False,
    ),
    json_response=True,
    stateless_http=True,
)


async def _handle_diag_list_tools(ctx, params) -> types.ListToolsResult:
    """Return the list of available diagnostics tools.

    The SDK dispatches request handlers as ``handler(ctx, params)``; both
    arguments are unused here because the tool list is static.
    """
    tools = [
        types.Tool(
            name=name,
            description=description,
            inputSchema=input_schema(fn),
        )
        for name, (fn, description) in _DIAG_TOOL_REGISTRY.items()
    ]
    return types.ListToolsResult(tools=tools)


async def _handle_diag_call_tool(ctx, params) -> types.CallToolResult:
    """Call a registered diagnostics tool by name.

    The SDK dispatches request handlers as ``handler(ctx, params)``, where
    ``params`` carries the tool name and arguments.
    """
    if params.name not in _DIAG_TOOL_REGISTRY:
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    text=f"Unknown tool '{params.name}'.",
                )
            ],
            isError=True,
        )

    fn, _ = _DIAG_TOOL_REGISTRY[params.name]
    try:
        if inspect.iscoroutinefunction(fn):
            result = await fn(**(params.arguments or {}))
        else:
            result = await asyncio.to_thread(fn, **(params.arguments or {}))
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    # Output goes to a model client: whitespace is spent tokens.
                    text=json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                )
            ]
        )
    except Exception:
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    text="Diagnostics tool failed.",
                )
            ],
            isError=True,
        )


_diag_mcp_server.add_request_handler(
    "tools/list", types.PaginatedRequestParams, _handle_diag_list_tools
)
_diag_mcp_server.add_request_handler(
    "tools/call", types.CallToolRequestParams, _handle_diag_call_tool
)


def diagnostics_token_ok(given: str) -> bool:
    """Whether `given` matches DIAGNOSTICS_MCP_TOKEN.

    Same rule as truthcv.adapters.http.agent_routes._agent_token_ok: an unset or empty secret
    matches nothing, so a deployment that never set the token cannot be
    reached by any bearer value, including an empty one.
    """
    secret = os.environ.get("DIAGNOSTICS_MCP_TOKEN", "").strip()
    if not secret:
        return False
    return hmac.compare_digest(
        given.encode("utf-8", "surrogateescape"), secret.encode("utf-8")
    )


# Exposed for truthcv/adapters/http/main.py: the ASGI app to forward /mcp/diagnostics requests
# to, and the session manager whose run() must wrap the app's lifetime (see
# truthcv/adapters/http/main.py's lifespan) — without it every request raises "Task group is
# not initialized".
diagnostics_mcp_app = _diag_mcp_http_app
diagnostics_session_manager = _diag_mcp_server.session_manager
