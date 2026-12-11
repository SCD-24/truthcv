"""Read-only profile tools for the diagnostics MCP endpoint.

get_truth returns the truth file (all sections, or one); get_uploaded_cv
returns the uploaded CV's metadata plus a page of its extracted text. Neither
writes, and neither returns the uploaded file's bytes or any filesystem path.
"""

from __future__ import annotations

import truthcv.domain.truth.pdf as _pdf
from truthcv.adapters.http.diagnostics_screenings import (
    _POSTING_TEXT_PAGE_DEFAULT,
    _POSTING_TEXT_PAGE_MAX,
    _bound,
)
from truthcv.domain.truth import load as _load_truth

_TRUTH_SECTIONS = ("experiences", "education", "skills", "hobbies", "profile")


def get_truth(section: str = "") -> dict:
    """The truth file: every section, or only `section` when one is given.

    `section` is one of experiences, education, skills, hobbies or profile;
    blank means all. Raises ValueError for any other section.
    """
    truth = _load_truth().to_dict()
    if not section:
        return truth
    if section not in _TRUTH_SECTIONS:
        raise ValueError(f"section must be one of: {', '.join(_TRUTH_SECTIONS)}")
    return {section: truth[section]}


def _file_metadata() -> dict | None:
    """Name, extension and size of the stored upload; never its path."""
    path = _pdf.profile_path()
    if path is None:
        return None
    return {
        "name": path.name,
        "extension": path.suffix,
        "size_bytes": path.stat().st_size,
    }


def get_uploaded_cv(offset: int = 0, limit: int = 8000) -> dict:
    """The uploaded CV's metadata plus a bounded page of its extracted text.

    Returns {"uploaded": false} when neither a stored file nor extracted text
    exists. `limit` <=0 means 8000 and is capped at 20000; a negative
    `offset` is treated as 0. `next_offset` is None once the text is
    exhausted. Never returns the file's bytes or its path.
    """
    text = _pdf.load_source_text()
    file = _file_metadata()
    if file is None and not text:
        return {"uploaded": False}
    start = max(offset, 0)
    end = start + _bound(limit, _POSTING_TEXT_PAGE_DEFAULT, _POSTING_TEXT_PAGE_MAX)
    return {
        "uploaded": True,
        "file": file,
        "extracted_text": {
            "total_length": len(text),
            "offset": start,
            "text": text[start:end],
            "next_offset": end if end < len(text) else None,
        },
    }
