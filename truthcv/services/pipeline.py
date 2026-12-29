"""Pipeline workflows: screening-aware URL filtering and application outcome notes.

Lives in the services layer so the agent tool adapter in
``truthcv/adapters/mcp/tools_pipeline.py`` stays a thin translation of arguments and
results, and so the same rules can be called from any other adapter without
importing the agent tool surface.
"""

from __future__ import annotations

import truthcv.domain.runs.store as _runs_store
from truthcv.domain.agentconfig.store import load as _agent_config_load
from truthcv.domain.screening import store as _screening_store
from truthcv.infra.identity.url import is_posting_url, posting_dedupe_key


def _strip_fragment(url: str) -> str:
    return url.split("#", 1)[0].strip()


def filter_unscreened_urls(
    urls: list[str], profiles: list[str] | None = None
) -> dict:
    """Given candidate posting URLs, return only those not already screened,
    in input order, without duplicates. URL fragments are ignored when
    comparing. LinkedIn search/listing pages (linkedin.com URLs that are not
    /jobs/view/<id>) are not postings and are dropped; the same LinkedIn job
    on any subdomain counts as one posting.

    When ``profiles`` is supplied and non-empty, a posting counts as screened
    once every profile in ``profiles`` is covered; otherwise it checks all
    enabled profiles from the agent config.

    Exists so the agent can check a batch of candidates in one call before it
    opens any of them, instead of screening each posting twice. The filter
    fails open: if the config or screening store cannot be read, the
    candidates are still filtered against what can be read, never rejected
    wholesale.
    """
    wanted = [p.strip() for p in (profiles or []) if isinstance(p, str) and p.strip()]
    resolved_profiles: list[str] | None = wanted or None
    if resolved_profiles is None:
        try:
            resolved_profiles = [
                p.name for p in _agent_config_load().profiles if p.enabled
            ]
        except Exception:
            resolved_profiles = None  # fail open: today's any-record behaviour
    try:
        screened = _screening_store.screened_dedupe_keys(resolved_profiles)
    except Exception:
        screened = set()
    seen: dict[str, str] = {}  # posting key -> first bare URL
    unscreened: list[str] = []
    dropped: list[dict] = []
    for url in urls or []:
        if not isinstance(url, str) or not url:
            continue
        bare = _strip_fragment(url)
        reason = _drop_reason(bare, seen, screened)
        if reason is None:
            unscreened.append(bare)
        else:
            dropped.append({"url": bare or url, **reason})
    return {"unscreened": unscreened, "dropped": dropped}


def _drop_reason(bare: str, seen: dict[str, str], screened: set) -> dict | None:
    """Why ``bare`` is dropped (a ``{reason, duplicate_of?}`` dict), or None
    to keep it. Records the posting key in ``seen`` on first sight."""
    if not bare or not is_posting_url(bare):
        return {"reason": "not_a_posting"}
    # Dedupe on the store's own posting key so candidates the store
    # treats as one posting are screened once.
    key = posting_dedupe_key(bare) or bare
    if key in seen:
        return {"reason": "duplicate", "duplicate_of": seen[key]}
    seen[key] = bare
    if key in screened:
        return {"reason": "previously_screened"}
    return None


def finish_application(run_id: str, url: str, outcome: str, note: str) -> dict:
    """Append the outcome of one application to the run record as a note.

    Exists so the agent can log each application's result against its run
    without changing the run's status or ending it: a note is informational,
    while status and termination belong to the run lifecycle. Every failure
    returns ``recorded: False`` with a reason rather than raising, because a
    missing note must never fail the application the agent is reporting on.
    """
    if not run_id:
        return {"ok": True, "recorded": False, "reason": "run_id required"}
    text = "[application]"
    if url:
        text += f" {url}"
    if outcome:
        text += f" outcome={outcome}"
    if note:
        text += f" - {note}"
    try:
        record = _runs_store.append_note(run_id, text)
    except Exception:
        return {"ok": True, "recorded": False, "reason": "store error"}
    if record is None:
        return {"ok": True, "recorded": False, "reason": "unknown run_id"}
    return {"ok": True, "recorded": True}
