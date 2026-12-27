"""Shared MCP Streamable-HTTP server factory and FastAPI-to-ASGI bridge."""

from __future__ import annotations

import asyncio
import inspect
import json
from typing import Any, Callable

from fastapi import Request
from fastapi.responses import StreamingResponse
from mcp import types
from mcp.server import Server
from mcp.server.transport_security import TransportSecuritySettings

from truthcv.infra.mcpschema import input_schema


def build_mcp_http_app(
    *,
    name: str,
    path: str,
    registry: dict[str, tuple[Callable[..., Any], str]],
    generic_error_text: str | None = None,
) -> tuple[Server, Any, Callable[..., Any], Callable[..., Any]]:
    """Create an MCP Server and its stateless JSON Streamable-HTTP ASGI app."""
    server = Server(name=name)
    http_app = server.streamable_http_app(
        streamable_http_path=path,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
        json_response=True,
        stateless_http=True,
    )

    async def _handle_list_tools(ctx, params) -> types.ListToolsResult:
        tools = [
            types.Tool(name=tname, description=desc, inputSchema=input_schema(fn))
            for tname, (fn, desc) in registry.items()
        ]
        return types.ListToolsResult(tools=tools)

    async def _handle_call_tool(ctx, params) -> types.CallToolResult:
        if params.name not in registry:
            return types.CallToolResult(
                content=[types.TextContent(type="text", text=f"Unknown tool '{params.name}'.")],
                isError=True,
            )
        fn, _ = registry[params.name]
        try:
            kwargs = params.arguments or {}
            result = (
                await fn(**kwargs)
                if inspect.iscoroutinefunction(fn)
                else await asyncio.to_thread(fn, **kwargs)
            )
            return types.CallToolResult(
                content=[
                    types.TextContent(
                        type="text",
                        text=json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                    )
                ]
            )
        except Exception as exc:
            text = generic_error_text if generic_error_text is not None else str(exc)
            return types.CallToolResult(
                content=[types.TextContent(type="text", text=text)],
                isError=True,
            )

    server.add_request_handler("tools/list", types.PaginatedRequestParams, _handle_list_tools)
    server.add_request_handler("tools/call", types.CallToolRequestParams, _handle_call_tool)
    return server, http_app, _handle_list_tools, _handle_call_tool


async def forward_to_asgi(asgi_app: Any, request: Request) -> StreamingResponse:
    """Forward a FastAPI Request to an inner ASGI app and return its StreamingResponse."""
    responses: list[dict[str, Any]] = []
    sent_body = False

    async def receive():
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": await request.body(), "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        responses.append(message)

    await asgi_app(request.scope, receive, send)

    status_code = 200
    headers: dict[str, str] = {}
    body_parts: list[bytes] = []
    for message in responses:
        if message["type"] == "http.response.start":
            status_code = message["status"]
            headers = {
                k.decode("latin-1"): v.decode("latin-1")
                for k, v in message.get("headers", [])
            }
        elif message["type"] == "http.response.body":
            body_parts.append(message.get("body", b""))
    return StreamingResponse(iter([b"".join(body_parts)]), status_code=status_code, headers=headers)
