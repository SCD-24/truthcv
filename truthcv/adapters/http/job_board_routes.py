"""Job-board routes: API keys for catalog boards and declarative API discovery/testing for custom boards."""

from __future__ import annotations

from fastapi import APIRouter

import truthcv.services.board_discovery as board_discovery_service
import truthcv.services.job_boards as job_boards_service
from truthcv.integrations.providers import get_provider

from .schemas import (
    BoardApiDiscoverRequest,
    BoardApiDiscoverResult,
    BoardApiTestRequest,
    BoardApiTestResult,
    JobBoardKeyStatus,
    JobBoardKeyUpdate,
    TestResult,
)

router = APIRouter()


@router.post("/job-boards/discover-api", response_model=BoardApiDiscoverResult)
def discover_job_board_api(body: BoardApiDiscoverRequest) -> BoardApiDiscoverResult:
    """Probe a custom job board URL for a public JSON or RSS/Atom feed and verify it live."""
    result = board_discovery_service.discover_board_api(
        body.url,
        search_url=body.search_url,
        sample_keywords=body.sample_keywords,
        sample_location=body.sample_location,
        allow_browser_probe=body.allow_browser_probe,
        provider_factory=get_provider,
    )
    return BoardApiDiscoverResult.model_validate(result)


@router.post("/job-boards/test-api", response_model=BoardApiTestResult)
def test_job_board_api(body: BoardApiTestRequest) -> BoardApiTestResult:
    """Validate and run one live test request against a declarative custom board API spec."""
    result = board_discovery_service.test_board_api(
        body.spec.model_dump(by_alias=False),
        sample_keywords=body.sample_keywords,
        sample_location=body.sample_location,
    )
    return BoardApiTestResult.model_validate(result)


@router.get("/job-boards/{source}/key", response_model=JobBoardKeyStatus)
def get_job_board_key(source: str) -> JobBoardKeyStatus:
    """Whether an API-backed board has a key saved. The key itself is never returned."""
    return JobBoardKeyStatus(**job_boards_service.key_status(source))


@router.put("/job-boards/{source}/key", response_model=JobBoardKeyStatus)
def put_job_board_key(source: str, body: JobBoardKeyUpdate) -> JobBoardKeyStatus:
    """Save (or, with an empty string, clear) an API-backed board's key."""
    return JobBoardKeyStatus(**job_boards_service.set_key(source, body.api_key))


@router.post("/job-boards/{source}/key/test", response_model=TestResult)
def test_job_board_key(source: str) -> TestResult:
    """Verify the saved key with one live request against the board's API."""
    ok, detail = job_boards_service.test_key(source)
    return TestResult(ok=ok, detail=detail)
