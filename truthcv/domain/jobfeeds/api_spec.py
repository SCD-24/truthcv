"""Declarative custom job-board API / RSS recipe schema and SSRF-safe HTTP helpers.

A ``BoardApiSpec`` lets a custom job board run on TruthCV's fast HTTP feed
channel (``mode == "api"``) without executing LLM-generated code or storing
session cookies. Recipes are strictly declarative JSON validated before storage
and re-validated (including DNS/IP checks on every redirect hop) before any
outbound network call.

Leaf module: imports only stdlib and (lazily) ``httpx`` so both
``truthcv.domain.agentconfig`` and ``truthcv.domain.jobfeeds`` can import it
without cycles.
"""

from __future__ import annotations

import ipaddress
import re
import socket
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urljoin, urlparse

FORMATS = frozenset({"json", "rss"})
METHODS = frozenset({"GET", "POST"})
PAGINATION_TYPES = frozenset({"none", "page", "offset"})
ALLOWED_QUERY_PLACEHOLDERS = frozenset({"keywords", "location", "page", "offset"})

# Hard operational ceilings enforced on every stored or tested spec.
MAX_PAGES_CEILING = 3
MAX_REDIRECTS = 3
MAX_RESPONSE_BYTES = 5 * 1024 * 1024  # 5 MiB (covers large unpaginated JSON catalogs like /api/jobsLight)
DEFAULT_TIMEOUT_SECONDS = 6.0

# Headers that carry auth/session secrets or break HTTP framing are forbidden
# in declarative specs — custom API mode is strictly for public/unauthenticated
# job-search endpoints.
FORBIDDEN_HEADERS = frozenset({
    "authorization",
    "cookie",
    "host",
    "proxy-authorization",
    "content-length",
    "transfer-encoding",
    "x-forwarded-for",
    "x-real-ip",
})

_PLACEHOLDER_RE = re.compile(r"\{([^{}]*)\}")
_SAFE_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9-]+$")
_SAFE_PATH_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

HostResolver = Callable[[str, int], list[str]]


@dataclass
class PaginationSpec:
    """Bounded pagination parameters for a custom board API."""

    type: str = "none"
    param: str = "page"
    start: int = 1
    step: int = 1
    max_pages: int = 1

    @classmethod
    def from_dict(cls, raw: object) -> PaginationSpec:
        if not isinstance(raw, dict):
            return cls()
        p_type = raw.get("type")
        param = raw.get("param")
        start = raw.get("start")
        step = raw.get("step")
        max_pages = raw.get("max_pages", raw.get("maxPages"))
        return cls(
            type=p_type if isinstance(p_type, str) else "none",
            param=param if isinstance(param, str) else "page",
            start=start if isinstance(start, int) and not isinstance(start, bool) else 1,
            step=step if isinstance(step, int) and not isinstance(step, bool) else 1,
            max_pages=max_pages if isinstance(max_pages, int) and not isinstance(max_pages, bool) else 1,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "type": self.type,
            "param": self.param,
            "start": self.start,
            "step": self.step,
            "max_pages": self.max_pages,
        }


@dataclass
class FieldMapping:
    """Dotted field paths (or URL template) mapping a JSON item to a FeedPosting."""

    title: str = ""
    url: str = ""
    url_template: str = ""
    company: str = ""
    location: str = ""
    posted_at: str = ""
    salary: str = ""
    language: str = ""
    description: str = ""

    @classmethod
    def from_dict(cls, raw: object) -> FieldMapping:
        if not isinstance(raw, dict):
            return cls()

        def _s(snake: str, camel: str | None = None) -> str:
            val = raw.get(snake)
            if val is None and camel:
                val = raw.get(camel)
            return val.strip() if isinstance(val, str) else ""

        return cls(
            title=_s("title"),
            url=_s("url"),
            url_template=_s("url_template", "urlTemplate"),
            company=_s("company"),
            location=_s("location"),
            posted_at=_s("posted_at", "postedAt"),
            salary=_s("salary"),
            language=_s("language"),
            description=_s("description"),
        )

    def to_dict(self) -> dict[str, str]:
        return {
            "title": self.title,
            "url": self.url,
            "url_template": self.url_template,
            "company": self.company,
            "location": self.location,
            "posted_at": self.posted_at,
            "salary": self.salary,
            "language": self.language,
            "description": self.description,
        }


@dataclass
class BoardApiSpec:
    """Declarative HTTP JSON or RSS/Atom feed recipe for one custom job board."""

    format: str = "json"
    method: str = "GET"
    url: str = ""
    query_params: dict[str, str] = field(default_factory=dict)
    body_template: dict[str, Any] | None = None
    headers: dict[str, str] = field(default_factory=dict)
    items_path: str = ""
    pagination: PaginationSpec = field(default_factory=PaginationSpec)
    fields: FieldMapping = field(default_factory=FieldMapping)
    fallback_to_direct: bool = True
    verified_at: str = ""

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> BoardApiSpec:
        fmt = raw.get("format", "json")
        method = raw.get("method", "GET")
        url = raw.get("url", "")
        qp_raw = raw.get("query_params", raw.get("queryParams"))
        query_params = (
            {str(k): str(v) for k, v in qp_raw.items() if isinstance(k, str) and isinstance(v, (str, int, float))}
            if isinstance(qp_raw, dict)
            else {}
        )
        body_raw = raw.get("body_template", raw.get("bodyTemplate"))
        body_template = dict(body_raw) if isinstance(body_raw, dict) else None
        hdr_raw = raw.get("headers")
        headers = (
            {str(k): str(v) for k, v in hdr_raw.items() if isinstance(k, str) and isinstance(v, str)}
            if isinstance(hdr_raw, dict)
            else {}
        )
        items_path = raw.get("items_path", raw.get("itemsPath", ""))
        fallback = raw.get("fallback_to_direct", raw.get("fallbackToDirect", True))
        verified_at = raw.get("verified_at", raw.get("verifiedAt", ""))
        return cls(
            format=fmt.strip().lower() if isinstance(fmt, str) else "json",
            method=method.strip().upper() if isinstance(method, str) else "GET",
            url=url.strip() if isinstance(url, str) else "",
            query_params=query_params,
            body_template=body_template,
            headers=headers,
            items_path=items_path.strip() if isinstance(items_path, str) else "",
            pagination=PaginationSpec.from_dict(raw.get("pagination")),
            fields=FieldMapping.from_dict(raw.get("fields")),
            fallback_to_direct=fallback if isinstance(fallback, bool) else True,
            verified_at=verified_at.strip() if isinstance(verified_at, str) else "",
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "format": self.format,
            "method": self.method,
            "url": self.url,
            "query_params": dict(self.query_params),
            "body_template": self.body_template,
            "headers": dict(self.headers),
            "items_path": self.items_path,
            "pagination": self.pagination.to_dict(),
            "fields": self.fields.to_dict(),
            "fallback_to_direct": self.fallback_to_direct,
            "verified_at": self.verified_at,
        }


def _placeholders_error(text: str, label: str) -> str | None:
    found = set(_PLACEHOLDER_RE.findall(text))
    unknown = found - ALLOWED_QUERY_PLACEHOLDERS
    if unknown:
        return f"{label} has unknown placeholder(s): {', '.join(sorted(unknown))}"
    stripped = _PLACEHOLDER_RE.sub("", text)
    if "{" in stripped or "}" in stripped:
        return f"{label} has malformed placeholder syntax"
    return None


def _url_syntax_error(url: str) -> str | None:
    if not url or not url.startswith("https://"):
        return "api_spec.url must start with https://"
    if any(ch.isspace() for ch in url) or _CONTROL_CHAR_RE.search(url):
        return "api_spec.url must not contain whitespace or control characters"
    # Replace allowed placeholders with a harmless token before URL parsing.
    probe = _PLACEHOLDER_RE.sub("placeholder", url)
    parsed = urlparse(probe)
    if parsed.scheme != "https" or not parsed.hostname:
        return "api_spec.url must have a valid hostname"
    if parsed.username or parsed.password:
        return "api_spec.url must not embed credentials"
    if parsed.port not in (None, 443):
        return "api_spec.url must use standard HTTPS port 443"
    host = parsed.hostname.casefold()
    if host in ("localhost",) or host.endswith(".local") or host.endswith(".internal") or "." not in host:
        return "api_spec.url must point to a public internet hostname"
    try:
        ip = ipaddress.ip_address(host)
        if not ip.is_global:
            return "api_spec.url must not target private or loopback IP addresses"
    except ValueError:
        pass
    return _placeholders_error(url, "api_spec.url")


def _headers_error(headers: dict[str, str]) -> str | None:
    if len(headers) > 12:
        return "api_spec.headers may contain at most 12 entries"
    for name, value in headers.items():
        if not _SAFE_HEADER_NAME_RE.match(name):
            return f"api_spec.headers has invalid header name {name!r}"
        if name.casefold() in FORBIDDEN_HEADERS:
            return f"api_spec.headers must not include {name!r} (no auth cookies or tokens)"
        if _CONTROL_CHAR_RE.search(value) or len(value) > 512:
            return f"api_spec.headers[{name!r}] has invalid or oversized value"
        try:
            value.encode("latin-1")
        except UnicodeEncodeError:
            return f"api_spec.headers[{name!r}] must be Latin-1 encodable"
    return None


def _body_placeholders_error(value: Any, depth: int = 0) -> str | None:
    if depth > 6:
        return "api_spec.body_template is nested too deeply"
    if isinstance(value, str):
        return _placeholders_error(value, "api_spec.body_template")
    if isinstance(value, list):
        for item in value:
            err = _body_placeholders_error(item, depth + 1)
            if err:
                return err
    elif isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(k, str):
                return "api_spec.body_template keys must be strings"
            err = _body_placeholders_error(v, depth + 1)
            if err:
                return err
    return None


def api_spec_error(raw: BoardApiSpec | dict[str, Any] | None) -> str | None:
    """Validate a declarative ``BoardApiSpec`` (or raw dict). Returns an error string or None."""
    if raw is None:
        return None
    if isinstance(raw, dict):
        spec = BoardApiSpec.from_dict(raw)
    elif isinstance(raw, BoardApiSpec):
        spec = raw
    else:
        return "api_spec must be an object"

    if spec.format not in FORMATS:
        return f"api_spec.format must be one of {', '.join(sorted(FORMATS))}"
    if spec.method not in METHODS:
        return f"api_spec.method must be one of {', '.join(sorted(METHODS))}"
    if spec.format == "rss" and spec.method != "GET":
        return "api_spec.method must be GET for rss format"
    if spec.method == "GET" and spec.body_template is not None:
        return "api_spec.body_template is only allowed with POST"

    url_err = _url_syntax_error(spec.url)
    if url_err:
        return url_err

    hdr_err = _headers_error(spec.headers)
    if hdr_err:
        return hdr_err

    for k, v in spec.query_params.items():
        if _CONTROL_CHAR_RE.search(k) or _CONTROL_CHAR_RE.search(v):
            return "api_spec.query_params must not contain control characters"
        err = _placeholders_error(v, f"api_spec.query_params[{k!r}]")
        if err:
            return err

    if spec.body_template is not None:
        err = _body_placeholders_error(spec.body_template)
        if err:
            return err

    if spec.items_path and not _SAFE_PATH_RE.match(spec.items_path):
        return "api_spec.items_path contains invalid characters"

    pg = spec.pagination
    if pg.type not in PAGINATION_TYPES:
        return f"api_spec.pagination.type must be one of {', '.join(sorted(PAGINATION_TYPES))}"
    if pg.max_pages < 1 or pg.max_pages > MAX_PAGES_CEILING:
        return f"api_spec.pagination.max_pages must be between 1 and {MAX_PAGES_CEILING}"
    if pg.step < 1 or pg.start < 0:
        return "api_spec.pagination has invalid start or step"
    if pg.type != "none" and (not pg.param or _CONTROL_CHAR_RE.search(pg.param)):
        return "api_spec.pagination.param must be non-empty when pagination is enabled"

    if spec.format == "json":
        if not spec.fields.title:
            return "api_spec.fields.title is required for json format"
        if not spec.fields.url and not spec.fields.url_template:
            return "api_spec.fields.url or api_spec.fields.url_template is required for json format"
        for fname in ("title", "url", "company", "location", "posted_at", "salary", "language", "description"):
            val = getattr(spec.fields, fname)
            if val and not _SAFE_PATH_RE.match(val):
                return f"api_spec.fields.{fname} contains invalid characters"
        if spec.fields.url_template:
            tpl = spec.fields.url_template
            if not tpl.startswith("https://"):
                return "api_spec.fields.url_template must start with https://"
            for ph in _PLACEHOLDER_RE.findall(tpl):
                if not ph or not _SAFE_PATH_RE.match(ph):
                    return "api_spec.fields.url_template contains an invalid field placeholder"
            stripped = _PLACEHOLDER_RE.sub("", tpl)
            if "{" in stripped or "}" in stripped:
                return "api_spec.fields.url_template has malformed placeholder syntax"

    return None


def extract_path(obj: Any, path: str) -> Any:
    """Safely traverse a dotted path (dict keys and non-negative integer list indices)."""
    if not path:
        return obj
    cur = obj
    for segment in path.split("."):
        if isinstance(cur, dict):
            if segment not in cur:
                return None
            cur = cur[segment]
        elif isinstance(cur, list) and segment.isdigit():
            idx = int(segment)
            if idx < 0 or idx >= len(cur):
                return None
            cur = cur[idx]
        else:
            return None
    return cur


def render_url_template(template: str, item: dict[str, Any], base_url: str = "") -> str:
    """Interpolate ``{field.path}`` tokens from ``item`` into ``template``."""
    if not template:
        return ""
    missing = False

    def _replace(match: re.Match[str]) -> str:
        nonlocal missing
        val = extract_path(item, match.group(1))
        if val is None or str(val).strip() == "":
            missing = True
            return ""
        return quote(str(val).strip(), safe="/-_.")

    rendered = _PLACEHOLDER_RE.sub(_replace, template).strip()
    if missing or not rendered:
        return ""
    if rendered.startswith("/") and base_url:
        rendered = urljoin(base_url, rendered)
    return rendered if rendered.startswith(("https://", "http://")) else ""


def _default_resolve_host(host: str, port: int) -> list[str]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return sorted({info[4][0] for info in infos if info[4]})


def _is_public_ip(raw_ip: str) -> bool:
    addr = ipaddress.ip_address(raw_ip)
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return bool(addr.is_global) and not (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def assert_public_url(url: str, resolve_host: HostResolver | None = None) -> None:
    """Raise ``ValueError`` if ``url`` is not a public HTTPS URL (SSRF guard)."""
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("Only public https:// URLs are allowed.")
    if parsed.username or parsed.password:
        raise ValueError("URLs with embedded credentials are not allowed.")
    if parsed.port not in (None, 443):
        raise ValueError("Only standard HTTPS port 443 is allowed.")
    host = parsed.hostname.casefold()
    if host in ("localhost",) or host.endswith(".local") or host.endswith(".internal") or "." not in host:
        raise ValueError(f"Host {host!r} is not a public internet host.")

    resolver = resolve_host or _default_resolve_host
    try:
        ips = resolver(host, 443)
    except OSError as exc:
        raise ValueError(f"Could not resolve host {host!r}: {exc}") from exc
    if not ips:
        raise ValueError(f"Host {host!r} resolved to no IP addresses.")
    for ip in ips:
        if not _is_public_ip(ip):
            raise ValueError(f"Host {host!r} resolved to non-public IP address.")


@dataclass
class SafeHttpResponse:
    """Bounded response returned by :func:`safe_request`."""

    status_code: int
    headers: dict[str, str]
    body: bytes
    final_url: str

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")


def safe_request(
    client: Any,
    method: str,
    url: str,
    *,
    params: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = MAX_RESPONSE_BYTES,
    resolve_host: HostResolver | None = None,
) -> SafeHttpResponse:
    """Execute one SSRF-checked, size-bounded HTTP request with manual redirect checks."""
    current_url = url
    current_method = method.upper()
    current_params = params
    current_body = json_body

    for _ in range(MAX_REDIRECTS + 1):
        assert_public_url(current_url, resolve_host=resolve_host)
        with client.stream(
            current_method,
            current_url,
            params=current_params,
            json=current_body if current_method == "POST" else None,
            headers=headers,
            timeout=timeout,
            follow_redirects=False,
        ) as resp:
            if resp.status_code in (301, 302, 303, 307, 308):
                location = resp.headers.get("location")
                if not location:
                    return SafeHttpResponse(
                        status_code=resp.status_code,
                        headers={k.lower(): v for k, v in resp.headers.items()},
                        body=b"",
                        final_url=str(resp.url),
                    )
                current_url = urljoin(str(resp.url), location)
                current_params = None
                if resp.status_code == 303:
                    current_method = "GET"
                    current_body = None
                continue

            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError(f"Response exceeded {max_bytes} byte limit.")
                chunks.append(chunk)
            return SafeHttpResponse(
                status_code=resp.status_code,
                headers={k.lower(): v for k, v in resp.headers.items()},
                body=b"".join(chunks),
                final_url=str(resp.url),
            )

    raise ValueError(f"Exceeded maximum of {MAX_REDIRECTS} redirects.")
