"""Bearer-token-authenticated, scoped MCP endpoint for external agents.

Exposes only the four tools an external agent needs to check whether a role or
company is already covered and record applications it submitted:

- ``record_application``: creates or updates a tracked application row
  (requiring non-empty ``company`` and ``role``, validating ``application_url``
  when supplied, and deduplicating by canonical URL).
- ``check_cooldown``: checks company/role blocklist and cooldown status.
- ``list_applications``: read-only paged summary and search over the ledger.
- ``get_application``: read-only single application summary.

Deliberately separate from ``truthcv.adapters.mcp.mcp_app``'s 23-tool internal
agent surface (cannot start runs, mutate screenings/approvals, read truth/CV
files, or generate documents) and separate from read-only ``/mcp/diagnostics``.
Guarded by ``APPLICATIONS_MCP_TOKEN`` (404 when unset or invalid).
"""

from __future__ import annotations

import hmac
import json
import os

from truthcv.adapters.http.diagnostics_applications import (
    get_application,
    list_applications,
)
from truthcv.adapters.http.mcp_bridge import build_mcp_http_app
from truthcv.domain.applications.model import (
    Attachment,
    Confirmation,
    FieldSubmitted,
)
from truthcv.domain.screening.cooldown import cooldown as _cooldown
from truthcv.infra.identity.url import validate_posting_url
import truthcv.services.applications as _applications_service


def _parse_json_or(value, expected_type: type, name: str):
    """Accept None, an instance of ``expected_type``, or a JSON string decoding to it."""
    if value is None:
        return None
    if isinstance(value, expected_type):
        return value
    if isinstance(value, str):
        decoded = json.loads(value)
        if not isinstance(decoded, expected_type):
            raise ValueError(
                f"{name} must be a {expected_type.__name__}; "
                f"got JSON string decoding to {type(decoded).__name__}"
            )
        return decoded
    raise ValueError(f"{name} must be a {expected_type.__name__}; got {type(value).__name__}")


def record_application(
    company: str,
    role: str,
    application_url: str = "",
    applied_date: str = "",
    status: str = "",
    method: str = "",
    submission_type: str = "",
    ats: str = "",
    posting: str = "",
    website: str = "",
    profile: str = "",
    notes: str = "",
    agent_name: str = "",
    fields_submitted: list | None = None,
    confirmation: dict | None = None,
    attachments: list | None = None,
    submitted: bool = True,
) -> dict:
    """Record a job application submitted by an external agent.

    Requires non-empty ``company`` and ``role`` so cooldown and blocklist checks
    always have valid keys. Deduplicates by canonical ``application_url`` when
    provided (returning ``created: false`` and patching any newly supplied
    fields on retry rather than creating a duplicate row).
    """
    clean_company = company.strip() if isinstance(company, str) else ""
    clean_role = role.strip() if isinstance(role, str) else ""
    if not clean_company:
        raise ValueError("company is required and cannot be blank.")
    if not clean_role:
        raise ValueError("role is required and cannot be blank.")

    clean_url = validate_posting_url(application_url) if application_url and application_url.strip() else ""
    clean_agent = agent_name.strip() if isinstance(agent_name, str) else ""

    fields: dict = {
        "company": clean_company,
        "role": clean_role,
        "submitted": bool(submitted),
        "capture_method": f"mcp:{clean_agent}" if clean_agent else "mcp:external",
    }
    for name, value in (
        ("application_url", clean_url),
        ("application_date", applied_date.strip() if isinstance(applied_date, str) else ""),
        ("status", status.strip() if isinstance(status, str) else ""),
        ("method", method.strip() if isinstance(method, str) else ""),
        ("submission_type", submission_type.strip() if isinstance(submission_type, str) else ""),
        ("ats", ats.strip() if isinstance(ats, str) else ""),
        ("posting", posting if isinstance(posting, str) else ""),
        ("website", website.strip() if isinstance(website, str) else ""),
        ("profile", profile.strip() if isinstance(profile, str) else ""),
        ("notes", notes if isinstance(notes, str) else ""),
    ):
        if value:
            fields[name] = value

    parsed_fields_submitted = (
        [FieldSubmitted.from_dict(f) for f in _parse_json_or(fields_submitted, list, "fields_submitted")]
        if fields_submitted is not None
        else None
    )
    parsed_confirmation = (
        Confirmation.from_dict(_parse_json_or(confirmation, dict, "confirmation"))
        if confirmation is not None
        else None
    )
    parsed_attachments = (
        [Attachment.from_dict(a) for a in _parse_json_or(attachments, list, "attachments")]
        if attachments is not None
        else None
    )

    app, created = _applications_service.record_application(
        fields,
        fields_submitted=parsed_fields_submitted,
        confirmation=parsed_confirmation,
        attachments=parsed_attachments,
        dedupe_by_url=True,
    )
    result = app.to_dict()
    result["created"] = created
    return result


def check_cooldown(company: str, role: str = "") -> dict:
    """Check whether ``company`` (optionally narrowed by ``role``) is blocked or in cooldown."""
    status = _cooldown(company, role or None)
    return {
        "in_cooldown": status.in_cooldown,
        "expires": status.expires,
        "blocked": status.blocked,
        "window": getattr(status, "window", None),
    }


_APPS_TOOL_REGISTRY = {
    "record_application": (
        record_application,
        "Records a job application submitted by an external agent in TruthCV's "
        "Applications ledger. Requires company and role; pass application_url "
        "(deduplicated by canonical URL so retries update the existing row "
        "with created=false), optional applied_date (YYYY-MM-DD), status, "
        "method, ats, posting, notes, agent_name, fields_submitted, "
        "confirmation, and attachments.",
    ),
    "check_cooldown": (
        check_cooldown,
        "Checks whether a company (and optional role) is blocked or in "
        "cooldown from a prior application or rejection. Read-only.",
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
        "posting_length and source_length.",
    ),
}


_apps_mcp_server, _apps_mcp_http_app, _handle_apps_list_tools, _handle_apps_call_tool = (
    build_mcp_http_app(
        name="truthcv-applications",
        path="/mcp/applications",
        registry=_APPS_TOOL_REGISTRY,
    )
)


def applications_token_ok(given: str) -> bool:
    """Whether ``given`` matches APPLICATIONS_MCP_TOKEN (empty/unset matches nothing)."""
    secret = os.environ.get("APPLICATIONS_MCP_TOKEN", "").strip()
    if not secret:
        return False
    return hmac.compare_digest(
        given.encode("utf-8", "surrogateescape"), secret.encode("utf-8")
    )


applications_mcp_app = _apps_mcp_http_app
applications_session_manager = _apps_mcp_server.session_manager
