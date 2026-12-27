"""truthcv.services.settings: error branches and key return shapes.

The data volume is isolated per test by conftest; providers are fakes.
"""

from __future__ import annotations

import pytest

import truthcv.integrations.modelrouting as modelrouting
import truthcv.infra.secretstore as secretstore
from truthcv.services import settings
from truthcv.services.errors import BadRequest

FERNET_KEY = "h2oN5GQVeWVhciVjWNImtAmWFyPGlrWvDCq8vXuqfmo="


@pytest.fixture()
def encrypted(monkeypatch):
    monkeypatch.setenv("ENCRYPTION_KEY", FERNET_KEY)


@pytest.fixture()
def resets(monkeypatch):
    calls = []
    monkeypatch.setattr("truthcv.integrations.providers.reset_provider", lambda: calls.append(1))
    return calls


def test_update_jev_without_encryption_is_bad_request(monkeypatch):
    monkeypatch.delenv("ENCRYPTION_KEY", raising=False)
    with pytest.raises(BadRequest, match=r"^Set ENCRYPTION_KEY in \.env first\.$"):
        settings.update_jev(None, True, None)


def test_update_jev_saves_and_returns_status(encrypted):
    status = settings.update_jev(" k ", True, None)
    assert status == {
        "key_set": True,
        "use_for_screening": True,
        "use_for_email_tracking": False,
        "encryption_available": True,
    }
    assert secretstore.get_connection("jev")["apiKey"] == "k"


def test_update_routing_unknown_connection():
    with pytest.raises(BadRequest, match=r"^unknown connection: nope$"):
        settings.update_routing({"default": {"connection": "nope", "model": "m"}})


def test_update_routing_unsupported_effort():
    with pytest.raises(BadRequest, match=r"^effort 'high' is not supported for ollama/llama3$"):
        settings.update_routing(
            {"tasks": {"t": {"connection": "ollama", "model": "llama3", "effort": "high"}}}
        )


def test_update_routing_null_clears_and_resets(resets):
    settings.update_routing({"tasks": {"t": {"connection": "claude", "model": "m"}}})
    routing = settings.update_routing({"tasks": {"t": None}, "default": None})
    assert routing.tasks == {} and routing.default is None
    assert modelrouting.load().tasks == {}
    assert resets == [1, 1]
