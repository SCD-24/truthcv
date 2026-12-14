"""FastAPI application: serves the wizard API and the built React bundle."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from mcp import types
from mcp.server import Server
from mcp.server.transport_security import TransportSecuritySettings

from truthcv.adapters.mcp.server import router as mcp_router, tool_specs
from truthcv.infra.mcpschema import input_schema
from truthcv.domain.companyresearch.claim_migration import migrate_claims_if_needed
from truthcv.domain.screening.purge_unreadable import purge_unreadable_once
from truthcv.services import screenings
from truthcv.services.runs import reconcile_orphaned_runs
from truthcv.services.errors import (
    BadGateway,
    BadRequest,
    Conflict,
    Forbidden,
    InternalError,
    NotFound,
    Refused,
    ServiceError,
    Unavailable,
    UpstreamRefused,
)
from truthcv.infra.storage import data_dir

from .config import cors_origins, port, public_url, static_dir
from .diagnostics_mcp import (
    diagnostics_mcp_app,
    diagnostics_session_manager,
    diagnostics_token_ok,
)
from .gmail_suggestion_routes import router as gmail_suggestion_router
from .job_routes import router as job_router
from .prompt_routes import prompt_router
from .routes import router

logger = logging.getLogger(__name__)

# Build MCP Server app for streamable-HTTP JSON-RPC endpoint
_mcp_server = Server(name="truthcv")
_mcp_http_app = _mcp_server.streamable_http_app(
    # Must match the path this app is reached at (the /mcp endpoint below
    # forwards the request scope verbatim, so scope["path"] is still "/mcp").
    streamable_http_path="/mcp",
    # The SDK's DNS-rebinding guard defaults to allowing only the `host` below,
    # which would 421 the agent's real requests: it reaches this service as
    # http://app:8080/mcp (docker-compose.yml TRUTHCV_MCP_URL), so the Host
    # header is "app:8080", not 127.0.0.1. That guard exists to stop a browser
    # rebinding onto a localhost server; this endpoint is not browser-facing and
    # is reachable only from inside the compose network, so turn it off rather
    # than hard-code a host list that breaks on every rename.
    transport_security=TransportSecuritySettings(
        enable_dns_rebinding_protection=False,
    ),
    json_response=True,
    stateless_http=True,
)

_TOOL_REGISTRY = tool_specs()

# Register MCP tool handlers on the server
async def _handle_list_tools(ctx, params) -> types.ListToolsResult:
    """Return the list of available tools.

    The SDK dispatches request handlers as ``handler(ctx, params)``; both
    arguments are unused here because the tool list is static.
    """
    tools = [
        types.Tool(
            name=name,
            description=description,
            inputSchema=input_schema(fn),
        )
        for name, (fn, description) in _TOOL_REGISTRY.items()
    ]
    return types.ListToolsResult(tools=tools)

async def _handle_call_tool(ctx, params) -> types.CallToolResult:
    """Call a registered tool by name.

    The SDK dispatches request handlers as ``handler(ctx, params)``, where
    ``params`` carries the tool name and arguments.
    """
    if params.name not in _TOOL_REGISTRY:
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    text=f"Unknown tool '{params.name}'.",
                )
            ],
            isError=True,
        )

    fn, _ = _TOOL_REGISTRY[params.name]
    try:
        kwargs = params.arguments or {}
        if inspect.iscoroutinefunction(fn):
            result = await fn(**kwargs)
        else:
            result = await asyncio.to_thread(fn, **kwargs)
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    text=json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                )
            ]
        )
    except Exception as e:
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    text=str(e),
                )
            ],
            isError=True,
        )

# The SDK validates the incoming `params` member against the type given here
# and hands the handler the result, so these must be the *params* models.
# Passing the whole request model (CallToolRequest) rejects every call with
# -32602 before the handler is reached, because the payload under `params`
# carries no nested `params` member for it to bind.
_mcp_server.add_request_handler(
    "tools/list", types.PaginatedRequestParams, _handle_list_tools
)
_mcp_server.add_request_handler(
    "tools/call", types.CallToolRequestParams, _handle_call_tool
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

    async with _mcp_server.session_manager.run():
        async with diagnostics_session_manager.run():
            yield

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
app.include_router(job_router)
app.include_router(gmail_suggestion_router)


# services/* raises framework-free domain exceptions; map them to the HTTP
# status codes and structured details the existing routes already promised.
# The MCP adapter needs no equivalent handler: _handle_call_tool (above)
# already catches any Exception and turns it into an isError=True result.
@app.exception_handler(ServiceError)
async def _service_error_handler(request: Request, exc: ServiceError):
    from fastapi.responses import JSONResponse

    if isinstance(exc, NotFound):
        status_code = 404
        detail = str(exc)
    elif isinstance(exc, Conflict):
        status_code = 409
        detail = exc.payload
    elif isinstance(exc, Refused):
        status_code = 422
        detail = exc.payload
    elif isinstance(exc, Unavailable):
        status_code = 503
        detail = str(exc)
    elif isinstance(exc, UpstreamRefused):
        status_code = exc.status
        detail = exc.detail
    elif isinstance(exc, BadRequest):
        status_code = 400
        detail = str(exc)
    elif isinstance(exc, Forbidden):
        status_code = 403
        detail = str(exc)
    elif isinstance(exc, InternalError):
        status_code = 500
        detail = str(exc)
    elif isinstance(exc, BadGateway):
        status_code = 502
        detail = str(exc)
    else:  # pragma: no cover - defensive: an unmapped ServiceError subclass
        status_code = 500
        detail = str(exc)
    return JSONResponse(status_code=status_code, content={"detail": detail})

from truthcv.adapters.http.browser_stream import relay as _browser_relay  # noqa: E402


@app.websocket("/api/browser/session/stream")
async def browser_session_stream(websocket: WebSocket) -> None:
    """noVNC relay for the attended sign-in session. See api/browser_stream.py."""
    await _browser_relay(websocket)

# Register the MCP streamable-HTTP JSON-RPC endpoint here (before _mount_static)
# to ensure it takes precedence over the SPA fallback.
@app.api_route("/mcp", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"])
async def mcp_json_rpc_endpoint(request: Request):
    """MCP streamable-HTTP JSON-RPC endpoint."""
    # Forward the request to the MCP ASGI app
    responses = []
    
    async def receive():
        # Return request body on first call
        if not hasattr(receive, "called"):
            receive.called = True
            body = await request.body()
            return {
                "type": "http.request",
                "body": body,
                "more_body": False,
            }
        # End of stream
        return {"type": "http.disconnect"}
    
    async def send(message):
        responses.append(message)
    
    # Call the ASGI app with the request scope
    await _mcp_http_app(request.scope, receive, send)
    
    # Reconstruct response from collected messages
    status_code = 200
    headers = {}
    body_parts = []
    
    for message in responses:
        if message["type"] == "http.response.start":
            status_code = message["status"]
            # Headers come as tuples of bytes: [(b'name', b'value'), ...]
            # Convert to dict with string keys/values
            raw_headers = message.get("headers", [])
            headers = {
                name.decode("latin-1"): value.decode("latin-1")
                for name, value in raw_headers
            }
        elif message["type"] == "http.response.body":
            body_parts.append(message.get("body", b""))
    
    body = b"".join(body_parts)
    return StreamingResponse(iter([body]), status_code=status_code, headers=headers)


@app.api_route("/mcp/diagnostics", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"])
async def mcp_diagnostics_json_rpc_endpoint(request: Request):
    """Read-only diagnostics MCP streamable-HTTP JSON-RPC endpoint.

    Guarded by DIAGNOSTICS_MCP_TOKEN as a bearer token (Authorization: Bearer
    <token>); 404 — not 401/403 — on a missing, malformed, wrong, or unset
    token, matching api.routes._agent_token_ok's convention so the response
    carries no authentication hint. The token itself is never logged.
    """
    auth_header = request.headers.get("authorization", "")
    scheme, _, token = auth_header.partition(" ")
    if scheme.lower() != "bearer" or not diagnostics_token_ok(token.strip()):
        raise HTTPException(status_code=404)

    # Forward the request to the diagnostics MCP ASGI app
    responses = []

    async def receive():
        if not hasattr(receive, "called"):
            receive.called = True
            body = await request.body()
            return {
                "type": "http.request",
                "body": body,
                "more_body": False,
            }
        return {"type": "http.disconnect"}

    async def send(message):
        responses.append(message)

    await diagnostics_mcp_app(request.scope, receive, send)

    status_code = 200
    headers = {}
    body_parts = []

    for message in responses:
        if message["type"] == "http.response.start":
            status_code = message["status"]
            raw_headers = message.get("headers", [])
            headers = {
                name.decode("latin-1"): value.decode("latin-1")
                for name, value in raw_headers
            }
        elif message["type"] == "http.response.body":
            body_parts.append(message.get("body", b""))

    body = b"".join(body_parts)
    return StreamingResponse(iter([body]), status_code=status_code, headers=headers)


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
