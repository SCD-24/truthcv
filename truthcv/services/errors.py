"""Framework-free domain exceptions raised by the services layer.

Nothing here imports FastAPI. ``truthcv/adapters/http/main.py`` maps each of these to an
``HTTPException`` for the HTTP adapter; the MCP adapter's
``_handle_call_tool`` already catches any ``Exception`` and turns it into an
``isError=True`` result, so these need no special handling there.
"""

from __future__ import annotations


class ServiceError(Exception):
    """Base class for every domain exception raised by truthcv/services/*."""

    status_code: int = 500

    def http_detail(self) -> dict | str:
        return str(self)


class NotFound(ServiceError):
    """The requested resource does not exist. Maps to HTTP 404."""

    status_code = 404


class Conflict(ServiceError):
    """The request conflicts with existing state. Maps to HTTP 409."""

    status_code = 409

    def __init__(self, message: str, payload: dict | None = None):
        super().__init__(message)
        self.payload = payload if payload is not None else {"detail": message}

    def http_detail(self) -> dict | str:
        return self.payload


class Refused(ServiceError):
    """The request is well-formed but not acceptable. Maps to HTTP 422."""

    status_code = 422

    def __init__(self, reason: str, payload: dict | str | None = None):
        super().__init__(reason)
        self.reason = reason
        self.payload = payload if payload is not None else reason

    def http_detail(self) -> dict | str:
        return self.payload


class Unavailable(ServiceError):
    """A required backend/dependency is unavailable. Maps to HTTP 503."""

    status_code = 503


class BadRequest(ServiceError):
    """The request is malformed or its input is invalid. Maps to HTTP 400."""

    status_code = 400


class Forbidden(ServiceError):
    """The caller is not allowed to do this. Maps to HTTP 403."""

    status_code = 403


class InternalError(ServiceError):
    """An unexpected server-side failure with a client-safe message. Maps to HTTP 500."""

    status_code = 500


class BadGateway(ServiceError):
    """An upstream dependency answered badly or not at all. Maps to HTTP 502."""

    status_code = 502


class UpstreamRefused(ServiceError):
    """An upstream service refused the call; relay its answer unchanged."""

    def __init__(self, status: int, detail: dict | str):
        super().__init__(status, detail)
        self.status = status
        self.status_code = status
        self.detail = detail

    def http_detail(self) -> dict | str:
        return self.detail
