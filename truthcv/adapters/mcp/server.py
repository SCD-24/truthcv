"""MCP tool surface registry and GET /mcp/tools healthcheck/introspection route."""

from __future__ import annotations

import inspect
from typing import Any, Callable

from fastapi import APIRouter

from truthcv.adapters.mcp.mcp_app import _TOOL_REGISTRY

# Live mapping of registered tool name -> callable, derived from mcp_app._TOOL_REGISTRY
# so the REST introspection route never drifts from the JSON-RPC MCP tool set.
TOOLS: dict[str, Callable[..., dict]] = {name: fn for name, (fn, _) in _TOOL_REGISTRY.items()}

router = APIRouter(prefix="/mcp")


def _tool_params(fn: Callable[..., dict]) -> list[str]:
    """The parameter names of a registered tool, in declaration order."""
    return list(inspect.signature(fn).parameters)


@router.get("/tools")
def list_tools() -> dict[str, list[dict[str, Any]]]:
    """Every registered tool with its parameter names."""
    tools = [{"name": name, "params": _tool_params(fn)} for name, fn in TOOLS.items()]
    return {"tools": tools}


def tool_specs() -> dict[str, tuple[Callable[..., dict], str]]:
    """The MCP tool registry: tool name -> (callable, description)."""
    return _TOOL_REGISTRY
