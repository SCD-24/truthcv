"""FastAPI application: serves the wizard API and the built React bundle."""

from __future__ import annotations

import asyncio
import logging
import re
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from truthcv.adapters.mcp.server import router as mcp_router, tool_specs
from truthcv.domain.companyresearch.claim_migration import migrate_claims_if_needed
from truthcv.domain.screening.purge_unreadable import purge_unreadable_once
from truthcv.services import screenings
from truthcv.services.runs import reconcile_orphaned_runs, reconcile_stale_runs
from truthcv.services.errors import ServiceError
from truthcv.infra.storage import data_dir

from .applications_mcp import (
    applications_mcp_app,
    applications_session_manager,
    applications_token_ok,
)
from .config import cors_origins, port, public_url, static_dir
from .diagnostics_mcp import (
    diagnostics_mcp_app,
    diagnostics_session_manager,
    diagnostics_token_ok,
)
from .gmail_suggestion_routes import router as gmail_suggestion_router
from .mcp_bridge import build_mcp_http_app, forward_to_asgi
from .prompt_routes import prompt_router
from .routes import router

logger = logging.getLogger(__name__)

_TOOL_REGISTRY = tool_specs()
_mcp_server, _mcp_http_app, _handle_list_tools, _handle_call_tool = build_mcp_http_app(
    name="truthcv",
    path="/mcp",
    registry=_TOOL_REGISTRY,
)


def _migrate_company_claims() -> None:
    """Run the startup company-claims migration; never let it block startup.

    Logs only counts, mappings, backup path and the company keys of new
    contradictions - never finding values.
    """
    try:
        report = migrate_claims_if_needed()
    except Exception:
        logger.exception("startup company-claims migration failed")
        return
    if report is None:
        return
    logger.info(
        "startup company-claims migration: to_map=%s total_findings=%s "
        "mapped_counts=%s mappings=%s backup=%s new_contradictions=%s",
        report["to_map"],
        report["total_findings"],
        report["mapped_counts"],
        report["mappings"],
        report["backup"],
        [c["company_key"] for c in report["new_contradictions"]],
    )


def _purge_unreadable_screenings() -> None:
    """Run the one-shot unreadable-screening purge; never block startup.

    Logs only counts and the backup path - never URLs or posting text.
    """
    try:
        report = purge_unreadable_once(delete_many=screenings.delete_screenings)
    except Exception:
        logger.exception("startup unreadable-screening purge failed")
        return
    if report is None:
        return
    logger.info(
        "startup unreadable-screening purge: deleted=%s protected=%s backup=%s",
        report["deleted"],
        report["protected"],
        report["backup"],
    )


# How often the API reaps running records whose liveness heartbeat went stale.
# Sleeping before the first tick gives any live RUN_ONCE container two 30s
# heartbeat intervals to check in after an app restart.
_STALE_RUN_REAP_INTERVAL_SECONDS = 60


async def _stale_run_reaper() -> None:
    """Periodically close running records whose heartbeat has timed out."""
    while True:
        await asyncio.sleep(_STALE_RUN_REAP_INTERVAL_SECONDS)
        try:
            reconcile_stale_runs()
        except Exception as e:
            logger.exception("periodic stale-run reconciliation failed: %s", e)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Run the MCP streamable-HTTP session manager for the app's lifetime.

    StreamableHTTPSessionManager.run() is what creates the task group every
    POST /mcp is dispatched through; without it each request raises
    "Task group is not initialized".
    """
    try:
        reconcile_orphaned_runs()
    except Exception as e:
        logger.exception("startup reconciliation of orphaned runs failed: %s", e)
        # Startup must not fail because of runs.json

    _migrate_company_claims()
    _purge_unreadable_screenings()

    reaper_task = asyncio.create_task(_stale_run_reaper())
    try:
        async with _mcp_server.session_manager.run():
            async with diagnostics_session_manager.run():
                async with applications_session_manager.run():
                    yield
    finally:
        reaper_task.cancel()
        with suppress(asyncio.CancelledError):
            await reaper_task

app = FastAPI(title="TruthCV", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(router)
app.include_router(mcp_router)
app.include_router(prompt_router)
app.include_router(gmail_suggestion_router)


# services/* raises framework-free domain exceptions; map them to the HTTP
# status codes and structured details the existing routes already promised.
# The MCP adapter needs no equivalent handler: _handle_call_tool (above)
# already catches any Exception and turns it into an isError=True result.
@app.exception_handler(ServiceError)
async def _service_error_handler(request: Request, exc: ServiceError):
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.http_detail()})

from truthcv.adapters.http.browser_stream import relay as _browser_relay  # noqa: E402


@app.websocket("/api/browser/session/stream")
async def browser_session_stream(websocket: WebSocket) -> None:
    """noVNC relay for the attended sign-in session. See api/browser_stream.py."""
    await _browser_relay(websocket)

# Register the MCP streamable-HTTP JSON-RPC endpoint here (before _mount_static)
# to ensure it takes precedence over the SPA fallback.
@app.api_route(
    "/mcp",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"],
    include_in_schema=False,
)
async def mcp_json_rpc_endpoint(request: Request):
    """MCP streamable-HTTP JSON-RPC endpoint."""
    return await forward_to_asgi(_mcp_http_app, request)


@app.api_route(
    "/mcp/diagnostics",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"],
    include_in_schema=False,
)
async def mcp_diagnostics_json_rpc_endpoint(request: Request):
    """Read-only diagnostics MCP streamable-HTTP JSON-RPC endpoint (404 when unauthenticated)."""
    auth_header = request.headers.get("authorization", "")
    scheme, _, token = auth_header.partition(" ")
    if scheme.lower() != "bearer" or not diagnostics_token_ok(token.strip()):
        raise HTTPException(status_code=404)
    return await forward_to_asgi(diagnostics_mcp_app, request)


@app.api_route(
    "/mcp/applications",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"],
    include_in_schema=False,
)
async def mcp_applications_json_rpc_endpoint(request: Request):
    """Scoped external-agent applications MCP endpoint (404 when unauthenticated)."""
    auth_header = request.headers.get("authorization", "")
    scheme, _, token = auth_header.partition(" ")
    if scheme.lower() != "bearer" or not applications_token_ok(token.strip()):
        raise HTTPException(status_code=404)
    return await forward_to_asgi(applications_mcp_app, request)


# Only rendered/uploaded CV and cover-letter documents may be fetched via
# /api/download/{name}; secrets.enc, YAML/JSON stores, and scratch text files
# sit flat in data_dir() and must never be served.
_DOWNLOADABLE_FILE_RE = re.compile(
    r"^(?:cv|cover_letter|canonical_cv|jobs_[0-9a-f]+|profile)(?:_[A-Za-z0-9._-]+)?\.(?:pdf|docx)$"
)


@app.get("/api/download/{name}")
def download(name: str) -> FileResponse:
    """Serve a generated file from the data volume (rendered CVs)."""
    if "/" in name or "\\" in name or ".." in name:
        raise HTTPException(status_code=400, detail="Invalid file name.")
    if not _DOWNLOADABLE_FILE_RE.match(name):
        raise HTTPException(status_code=404, detail="File not found.")
    path = data_dir() / name
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File not found.")
    return FileResponse(str(path), filename=name)


def _mount_static() -> None:
    """Mount the built frontend with SPA fallback, if the bundle exists."""
    root = static_dir()
    if not root.exists():
        return

    assets = root / "assets"
    if assets.exists():
        app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")

    @app.get("/{full_path:path}")
    def spa(full_path: str) -> FileResponse:  # noqa: ANN001
        # Don't serve SPA for /api or /mcp paths
        if full_path.startswith("api/") or full_path.startswith("mcp"):
            raise HTTPException(status_code=404, detail="Not found")
        index = root / "index.html"
        candidate = root / full_path
        if full_path and candidate.is_file() and candidate != index:
            return FileResponse(str(candidate))
        if not index.exists():
            raise HTTPException(status_code=404, detail="Frontend bundle not built.")
        # index.html names the hashed asset files, so a browser that caches it
        # keeps loading whichever bundle was current when it was cached — a
        # deployed fix then never reaches the page. The assets themselves are
        # content-hashed and stay cacheable; only this document must be
        # re-fetched.
        return FileResponse(str(index), headers={"Cache-Control": "no-store"})


_mount_static()


def main() -> None:  # pragma: no cover
    import uvicorn

    print(f"TruthCV is running at {public_url()}", flush=True)
    uvicorn.run(app, host="0.0.0.0", port=port())


if __name__ == "__main__":  # pragma: no cover
    main()
