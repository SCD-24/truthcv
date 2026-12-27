"""Direct route-precedence tests for overlapping static-vs-parameterised HTTP routes."""

from __future__ import annotations

from fastapi.routing import _IncludedRouter
from fastapi.testclient import TestClient

from truthcv.adapters.http.main import app
from truthcv.services import gmail as gmail_service


def _iter_routes(routes):
    for route in routes:
        if isinstance(route, _IncludedRouter):
            yield from _iter_routes(route.effective_candidates())
        else:
            original = getattr(route, "original_route", route)
            starlette = getattr(route, "starlette_route", None)
            path = getattr(route, "path", None) if starlette is None else starlette.path
            if not isinstance(path, str):
                path = getattr(original, "path", None)
            yield path, set(getattr(original, "methods", None) or ())


def _route_index(path: str, method: str) -> int:
    for idx, (rpath, methods) in enumerate(_iter_routes(app.routes)):
        if rpath == path and method in methods:
            return idx
    raise AssertionError(f"Route not found: {method} {path}")


def test_static_routes_precede_parameterised_siblings():
    """Specific static paths must register ahead of overlapping /{param} siblings."""
    precedence_pairs = [
        (("/api/screenings/approvals", "PATCH"), ("/api/screenings/{screening_id}", "PATCH")),
        (("/api/company-findings/contradictions", "GET"), ("/api/company-findings/{company}", "GET")),
        (("/api/auth/gmail/start", "POST"), ("/api/auth/{provider}/start", "POST")),
        (("/api/job-boards/discover-api", "POST"), ("/api/job-boards/{source}/key", "PUT")),
    ]
    for (static_path, static_method), (param_path, param_method) in precedence_pairs:
        assert _route_index(static_path, static_method) < _route_index(param_path, param_method), (
            f"{static_method} {static_path} must precede {param_method} {param_path}"
        )


def test_gmail_start_is_matched_before_generic_provider_start(data_dir):
    assert not gmail_service.tracking_enabled()
    r = TestClient(app).post("/api/auth/gmail/start")
    assert r.status_code == 403
    assert "Gmail response-tracking" in r.json()["detail"]
