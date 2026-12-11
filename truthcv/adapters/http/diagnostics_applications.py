"""Read-only application tools for the diagnostics MCP endpoint.

list_applications summarises and searches; get_application returns one record
with posting and document sources replaced by their lengths;
get_application_text pages the posting, CV or cover-letter text. None write.
"""

from __future__ import annotations

from pathlib import PurePosixPath

import truthcv.domain.applications.store as _applications_store
import truthcv.services.applications as _applications_service
from truthcv.adapters.http.diagnostics_paging import _clamp_limit
from truthcv.adapters.http.diagnostics_screenings import (
    _POSTING_TEXT_PAGE_DEFAULT,
    _POSTING_TEXT_PAGE_MAX,
)

_DOCUMENT_ATTRS = {"cv": "cv_document", "cover_letter": "cover_letter_document"}
_TEXT_KINDS = ("posting", *_DOCUMENT_ATTRS)


def _application_summary(a) -> dict:
    """A read-only summary of one tracked application."""
    return {
        "id": a.id,
        "company": a.company,
        "role": a.role,
        "status": a.status,
        "submitted": a.submitted,
        "submission_type": a.submission_type,
        "application_date": a.application_date,
        "profile": a.profile,
        "run_id": a.run_id,
        "screening_id": a.screening_id,
    }


def list_applications(limit: int = 0, offset: int = 0, q: str = "") -> dict:
    """A summarised page of tracked applications, newest-created first.

    `q` is the service search (case-insensitive substring of company,
    website, application_url, notes, posting, role); blank means no filter.
    `total` is the filtered count. `limit` is clamped by `_clamp_limit`
    (default 20, cap 200; <=0 means the default).
    """
    records = _applications_service.list_applications(q)
    total = len(records)
    if offset > 0:
        records = records[offset:]
    records = records[:_clamp_limit(limit)]
    return {"total": total, "applications": [_application_summary(a) for a in records]}


def _document_text(a, kind: str) -> str:
    """The text of `kind` ('posting', 'cv' or 'cover_letter') on `a`, or ''."""
    if kind == "posting":
        return a.posting or ""
    doc = getattr(a, _DOCUMENT_ATTRS[kind])
    return (doc.source if doc else "") or ""


def _attachment_view(attachment: dict) -> dict:
    """An attachment as {kind, name}; the agent-supplied path never leaves."""
    path = (attachment.get("path") or "").replace("\\", "/")
    return {"kind": attachment.get("kind"), "name": PurePosixPath(path).name}


def get_application(application_id: str) -> dict:
    """One application with posting and document sources as lengths only.

    Returns {} for an unknown id. `posting` becomes `posting_length`, and each
    present document's `source` becomes `source_length`; use
    `get_application_text` to read the text itself. Each attachment's `path`
    is replaced by its basename under `name`; no absolute path is returned.
    """
    a = _applications_store.get(application_id)
    if a is None:
        return {}
    record = a.to_dict()
    record["posting_length"] = len(record.pop("posting", "") or "")
    for attr in _DOCUMENT_ATTRS.values():
        doc = record.get(attr)
        if doc is not None:
            doc["source_length"] = len(doc.pop("source", "") or "")
    record["attachments"] = [_attachment_view(x) for x in record.get("attachments", [])]
    return record


def get_application_text(
    application_id: str, kind: str, offset: int = 0, limit: int = 8000
) -> dict:
    """A bounded page of an application's posting, CV or cover-letter text.

    `kind` is 'posting', 'cv' or 'cover_letter'. Returns {} for an unknown id
    and {"error": ...} for another kind. `limit` <=0 means 8000 and is capped
    at 20000; a negative `offset` is treated as 0. `next_offset` is None once
    the text is exhausted.
    """
    a = _applications_store.get(application_id)
    if a is None:
        return {}
    if kind not in _TEXT_KINDS:
        return {"error": f"kind must be one of: {', '.join(_TEXT_KINDS)}"}
    text = _document_text(a, kind)
    start = max(offset, 0)
    size = _POSTING_TEXT_PAGE_DEFAULT if limit <= 0 else min(limit, _POSTING_TEXT_PAGE_MAX)
    end = start + size
    return {
        "kind": kind,
        "total_length": len(text),
        "offset": start,
        "text": text[start:end],
        "next_offset": end if end < len(text) else None,
    }
