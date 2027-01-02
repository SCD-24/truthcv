"""Analytics routes: aggregated pipeline and screening metrics."""

from __future__ import annotations

from dataclasses import asdict

from fastapi import APIRouter, Query

import truthcv.services.analytics as analytics_service

from .schemas import PipelineAnalyticsModel

router = APIRouter()


@router.get("/analytics/pipeline", response_model=PipelineAnalyticsModel)
def get_pipeline_analytics(
    days: int | None = Query(default=None, ge=1, le=3650),
) -> PipelineAnalyticsModel:
    """Aggregated screening/discovery funnel, rejection reasons, source conversion,
    blockers, and linked screening-to-profile attribution.
    """
    summary = analytics_service.compute_pipeline_analytics(days=days)
    return PipelineAnalyticsModel.model_validate(asdict(summary))
