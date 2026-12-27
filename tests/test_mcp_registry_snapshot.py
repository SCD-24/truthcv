"""Contract tests for the live agent MCP tool registry."""

from __future__ import annotations

from truthcv.adapters.mcp.mcp_app import _TOOL_REGISTRY
from truthcv.infra.mcpschema import INTERNAL_PARAMS, input_schema


def test_mcp_tool_registry_schemas_are_well_formed():
    assert len(_TOOL_REGISTRY) >= 20
    for name, (fn, description) in _TOOL_REGISTRY.items():
        assert description.strip(), f"MCP tool {name} must have a non-empty description"
        schema = input_schema(fn)
        assert schema["type"] == "object"
        props = schema.get("properties", {})
        for internal in INTERNAL_PARAMS:
            assert internal not in props, f"Internal param {internal} leaked into {name} schema"
