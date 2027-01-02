"""Pipeline analytics aggregation over the screening and application stores.

Computes lightweight server-side rollups from the cached screening store so the
Analytics page can render the Discovery -> Screening -> Approval -> Application
funnel without shipping tens of thousands of raw screening records to the
browser.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import date, timedelta
from urllib.parse import urlparse

import truthcv.domain.applications.store as app_store
import truthcv.domain.screening.store as screening_store
from truthcv.domain.screening.model import Screening
from truthcv.domain.screening.rejection_categories import normalize_failing_criterion

_MAX_SOURCES = 10
_KNOWN_CHANNELS = frozenset({"direct", "feed", "dork", "imported", "agent", "manual"})
_HOST_PREFIXES = ("www.", "jobs.", "job-boards.", "careers.")


@dataclass(frozen=True)
class PipelineFunnel:
    total: int
    evaluated: int
    unreadable: int
    passed: int
    deferred: int
    rejected: int
    pending_approval: int
    approved_queued: int
    applied: int
    operator_rejected: int


@dataclass(frozen=True)
class CategoryCount:
    key: str
    count: int


@dataclass(frozen=True)
class SourceConversion:
    source: str
    total: int
    evaluated: int
    surfaced: int
    applied: int
    unreadable: int


@dataclass(frozen=True)
class PipelineAnalytics:
    days: int | None
    funnel: PipelineFunnel
    rejection_reasons: list[CategoryCount]
    sources: list[SourceConversion]
    screening_blockers: list[CategoryCount]
    active_apply_blockers: list[CategoryCount]
    screening_profiles: dict[str, str]


def _parse_iso_date(raw: str) -> date | None:
    """Parse a leading YYYY-MM-DD prefix, returning None on blank/malformed input."""
    text = (raw or "").strip()
    if len(text) < 10:
        return None
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        return None


def _screening_date(screening: Screening) -> date | None:
    return _parse_iso_date(screening.screened_date) or _parse_iso_date(screening.created_at)


def normalize_source(raw: str) -> str:
    """Collapse free-text/URL screening sources into clean channel/board labels."""
    text = (raw or "").strip().casefold()
    if not text:
        return "unspecified"
    if text in _KNOWN_CHANNELS:
        return text
    if text.startswith("dork/"):
        return "dork"
    if text.startswith(("http://", "https://")):
        host = (urlparse(text).hostname or "").casefold()
        for prefix in _HOST_PREFIXES:
            if host.startswith(prefix):
                host = host[len(prefix):]
        return host or "other"
    token = text.split()[0].split("(")[0].strip(" ;,")
    if token.endswith("/api"):
        token = token[:-4]
    return token or "unspecified"


def compute_pipeline_analytics(
    days: int | None = None,
    *,
    today: date | None = None,
) -> PipelineAnalytics:
    """Aggregate screening pipeline metrics over an optional trailing day window.

    ``screening_profiles`` is always computed across all screenings for any
    screening id linked from an application, so application profile attribution
    stays complete regardless of the screening time window.
    """
    ref_day = today or date.today()
    cutoff = ref_day - timedelta(days=days) if days is not None else None

    apps = app_store.load_all()
    linked_ids = {a.screening_id for a in apps if a.screening_id}
    screenings = screening_store.load_all()

    screening_profiles: dict[str, str] = {}
    active_apply_blockers_counter: Counter[str] = Counter()

    total = 0
    evaluated = 0
    unreadable = 0
    passed = 0
    deferred = 0
    rejected = 0
    pending_approval = 0
    approved_queued = 0
    applied = 0
    operator_rejected = 0

    rejection_reasons_counter: Counter[str] = Counter()
    screening_blockers_counter: Counter[str] = Counter()
    source_stats: dict[str, list[int]] = {}  # [total, evaluated, surfaced, applied, unreadable]

    for s in screenings:
        if s.id in linked_ids and s.profile:
            screening_profiles[s.id] = s.profile

        # Live operational queue state is always counted across all screenings so
        # narrowing the time window never hides pending approvals or active blockers.
        if s.approval == "pending":
            pending_approval += 1
        elif s.approval == "approved":
            approved_queued += 1
        if s.apply_blocker and s.approval not in ("applied", "rejected"):
            active_apply_blockers_counter[s.apply_blocker] += 1

        if cutoff is not None:
            s_date = _screening_date(s)
            if s_date is None or s_date < cutoff:
                continue

        total += 1
        src = normalize_source(s.source)
        bucket = source_stats.get(src)
        if bucket is None:
            bucket = [0, 0, 0, 0, 0]
            source_stats[src] = bucket
        bucket[0] += 1

        if s.verdict:
            evaluated += 1
            bucket[1] += 1

        if s.screening_blocker:
            unreadable += 1
            bucket[4] += 1
            screening_blockers_counter[s.screening_blocker] += 1

        if s.verdict == "passed":
            passed += 1
            bucket[2] += 1
        elif s.verdict == "deferred":
            deferred += 1
            bucket[2] += 1
        elif s.verdict == "rejected":
            rejected += 1
            cat = normalize_failing_criterion(s.failing_criterion) or "other"
            rejection_reasons_counter[cat] += 1

        if s.approval == "applied":
            applied += 1
            bucket[3] += 1
        elif s.approval == "rejected":
            operator_rejected += 1

    ordered_sources = sorted(
        ((k, v) for k, v in source_stats.items() if k != "other"),
        key=lambda kv: (-kv[1][3], -kv[1][2], -kv[1][0], kv[0]),
    )
    top_sources: list[SourceConversion] = []
    other_totals = list(source_stats.get("other", [0, 0, 0, 0, 0]))
    for idx, (src_name, counts) in enumerate(ordered_sources):
        if idx < _MAX_SOURCES:
            top_sources.append(
                SourceConversion(
                    source=src_name,
                    total=counts[0],
                    evaluated=counts[1],
                    surfaced=counts[2],
                    applied=counts[3],
                    unreadable=counts[4],
                )
            )
        else:
            for i in range(5):
                other_totals[i] += counts[i]
    if other_totals[0] > 0:
        top_sources.append(
            SourceConversion(
                source="other",
                total=other_totals[0],
                evaluated=other_totals[1],
                surfaced=other_totals[2],
                applied=other_totals[3],
                unreadable=other_totals[4],
            )
        )

    return PipelineAnalytics(
        days=days,
        funnel=PipelineFunnel(
            total=total,
            evaluated=evaluated,
            unreadable=unreadable,
            passed=passed,
            deferred=deferred,
            rejected=rejected,
            pending_approval=pending_approval,
            approved_queued=approved_queued,
            applied=applied,
            operator_rejected=operator_rejected,
        ),
        rejection_reasons=[
            CategoryCount(key=k, count=v)
            for k, v in sorted(rejection_reasons_counter.items(), key=lambda kv: (-kv[1], kv[0]))
        ],
        sources=top_sources,
        screening_blockers=[
            CategoryCount(key=k, count=v)
            for k, v in sorted(screening_blockers_counter.items(), key=lambda kv: (-kv[1], kv[0]))
        ],
        active_apply_blockers=[
            CategoryCount(key=k, count=v)
            for k, v in sorted(active_apply_blockers_counter.items(), key=lambda kv: (-kv[1], kv[0]))
        ],
        screening_profiles=screening_profiles,
    )
