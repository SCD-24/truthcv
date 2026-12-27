"""Settings workflows: Jev settings and model routing updates."""

from __future__ import annotations

import truthcv.integrations.modelrouting as modelrouting
import truthcv.integrations.providers as _providers
import truthcv.infra.secretstore as secretstore
from truthcv.integrations.connections import catalog
from truthcv.integrations.providers.base import supports_effort_levels
from truthcv.services.errors import BadRequest

_NO_ENCRYPTION = "Set ENCRYPTION_KEY in .env first."


def jev_status() -> dict:
    """Whether Jev cross-checking is configured. The key itself is never returned.

    Exists so GET and PUT /settings/jev shape the same status.
    """
    conn = secretstore.get_connection("jev")
    return {
        "key_set": bool(conn.get("apiKey")),
        "use_for_screening": conn.get("useForScreening") is True,
        "use_for_email_tracking": conn.get("useForEmailTracking") is True,
        "encryption_available": secretstore.encryption_available(),
    }


def update_jev(
    api_key: str | None,
    use_for_screening: bool | None,
    use_for_email_tracking: bool | None,
) -> dict:
    """Save (or, with an empty string, clear) the Jev API key and/or the
    useForScreening / useForEmailTracking toggles. Saving a non-empty key
    requires encryption. Returns the fresh jev_status()."""
    updates: dict = {}
    if api_key is not None:
        updates["apiKey"] = api_key.strip() or None
    if use_for_screening is not None:
        updates["useForScreening"] = use_for_screening
    if use_for_email_tracking is not None:
        updates["useForEmailTracking"] = use_for_email_tracking
    # Any persisted field — including the toggle — is written through the
    # same encrypted store as the key, so a write of either kind needs a
    # valid ENCRYPTION_KEY, not just a non-empty api_key.
    if updates and not secretstore.encryption_available():
        raise BadRequest(_NO_ENCRYPTION)
    if updates:
        secretstore.set_connection("jev", updates)
    return jev_status()


def _validate_routes(update: dict) -> None:
    """Validate all connections and effort levels in the update before applying."""
    for route_dict in _all_routes_in_dict(update):
        connection = route_dict.get("connection")
        if connection not in catalog.CARDS:
            raise BadRequest(f"unknown connection: {connection}")
        effort = route_dict.get("effort", "")
        if effort and not supports_effort_levels(connection, route_dict.get("model", "")):
            raise BadRequest(
                f"effort '{effort}' is not supported for {connection}/{route_dict.get('model', '')}"
            )


def _merge_named(stored: dict, sent: dict | None) -> None:
    """Merge a name->route map; a None route clears that name."""
    for name, route in (sent or {}).items():
        if route is None:
            stored.pop(name, None)
        else:
            stored[name] = route


def update_routing(update: dict) -> modelrouting.Routing:
    """Merge only the fields the client sent onto the stored routing.

    ``update`` is the body dumped with exclude_unset only, so an explicit null
    is distinguishable from an absent field: it clears that route
    (`default`/`agent` sent as null, or a `tasks` entry sent as null, removes
    it) instead of leaving the stored value untouched. Returns the saved
    Routing.
    """
    # Load current routing
    stored_dict = modelrouting.load().to_dict()
    _validate_routes(update)

    # Merge: update the stored dict with only the fields that were sent.
    # A None value clears the corresponding route rather than being ignored.
    if "tasks" in update:
        _merge_named(stored_dict["tasks"], update["tasks"])
    if "agent" in update:
        stored_dict["agent"] = update["agent"]
    if "default" in update:
        stored_dict["default"] = update["default"]
    if "agent_stages" in update:
        _merge_named(stored_dict["agent_stages"], update["agent_stages"])

    # Parse back to Routing and save
    routing = modelrouting.Routing.from_dict(stored_dict)
    modelrouting.save(routing)
    _providers.reset_provider()

    # Return fresh routing
    return routing


def _all_routes_in_dict(d: dict) -> list[dict]:
    """Collect all route dicts from a routing update dict."""
    routes = []
    if "agent" in d and isinstance(d["agent"], dict):
        routes.append(d["agent"])
    if "default" in d and isinstance(d["default"], dict):
        routes.append(d["default"])
    if "tasks" in d and isinstance(d["tasks"], dict):
        for route in d["tasks"].values():
            if isinstance(route, dict):
                routes.append(route)
    if "agent_stages" in d and isinstance(d["agent_stages"], dict):
        for route in d["agent_stages"].values():
            if isinstance(route, dict):
                routes.append(route)
    return routes
