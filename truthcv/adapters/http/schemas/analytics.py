"""Analytics response schemas (camelCase wire contract)."""

from __future__ import annotations

from pydantic import Field

from .common import _Camel


class PipelineFunnelModel(_Camel):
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


class AnalyticsCategoryCountModel(_Camel):
    key: str
    count: int


class SourceConversionModel(_Camel):
    source: str
    total: int
    evaluated: int
    surfaced: int
    applied: int
    unreadable: int


class PipelineAnalyticsModel(_Camel):
    days: int | None = None
    funnel: PipelineFunnelModel
    rejection_reasons: list[AnalyticsCategoryCountModel] = Field(default_factory=list)
    sources: list[SourceConversionModel] = Field(default_factory=list)
    screening_blockers: list[AnalyticsCategoryCountModel] = Field(default_factory=list)
    active_apply_blockers: list[AnalyticsCategoryCountModel] = Field(default_factory=list)
    screening_profiles: dict[str, str] = Field(default_factory=dict)
