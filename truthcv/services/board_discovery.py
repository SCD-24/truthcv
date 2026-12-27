"""Two-tier custom job-board API & RSS discovery service.

Adapts ``reverse-api-engineer``'s capture -> analyze -> live-verify workflow to
TruthCV's declarative ``BoardApiSpec`` contract:

1. **Tier 1 (fast HTTP probe — no browser needed):** Fetches the board URL via
   SSRF-safe ``httpx``, immediately flags Cloudflare/DataDome WAFs so we don't
   waste tokens, discovers ``<link rel="alternate">`` RSS/Atom feeds and common
   public JSON endpoints (``/api/jobs``, ``/api/jobsLight``, etc.), maps fields
   (via TruthCV's configured LLM provider with deterministic fallback), and
   verifies the spec live via :func:`probe_api_spec`.
2. **Tier 2 (browser XHR capture via ``@playwright/mcp``):** When Tier 1 lands
   on a non-WAF SPA with no obvious JSON/RSS endpoint, checks the browser
   interlock (agent supervisor idle and no attended sign-in session open),
   navigates via ``http://browser:8931/mcp``, calls ``browser_network_requests``,
   probes captured JSON/API XHR URLs safely over ``httpx``, synthesizes a
   ``BoardApiSpec``, and verifies it live before returning.

Never executes LLM-generated code and never persists auth cookies or tokens.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urljoin, urlparse

from truthcv.domain.agentconfig import store as agent_config_store
from truthcv.domain.jobfeeds.api_spec import (
    BoardApiSpec,
    FieldMapping,
    HostResolver,
    api_spec_error,
    assert_public_url,
    extract_path,
    safe_request,
)
from truthcv.domain.jobfeeds.custom_api import DEFAULT_USER_AGENT, detect_waf, probe_api_spec
from truthcv.services import browser as browser_service
from truthcv.services import supervisor as supervisor_service
from truthcv.services.errors import BadRequest, Unavailable, UpstreamRefused

__all__ = ["discover_board_api", "test_board_api"]

_LINK_TAG_RE = re.compile(r"<link\b[^>]*>", re.IGNORECASE)
_ATTR_RE = re.compile(r'([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s>]+))')
_API_URL_RE = re.compile(r'(?:https://[a-zA-Z0-9.-]+)?/api(?:/v\d+)?/[a-zA-Z0-9_/-]{2,60}')
_HTTPS_URL_RE = re.compile(r"https://[^\s\"'<>()\[\]]+")

_COMMON_JSON_PATHS = (
    "/api/jobs",
    "/api/jobsLight",
    "/api/v1/jobs",
    "/api/v2/jobs",
    "/api/job-board-api",
    "/jobs.json",
)
_COMMON_RSS_PATHS = ("/rss.xml", "/jobs.rss", "/feed", "/rss")

_STATIC_EXT_RE = re.compile(
    r"\.(?:js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map|mp4|webm|pdf)(?:$|[?#])",
    re.IGNORECASE,
)
_NOISE_HOSTS = (
    "google-analytics.com",
    "googletagmanager.com",
    "doubleclick.net",
    "googlesyndication.com",
    "facebook.net",
    "facebook.com",
    "clarity.ms",
    "hotjar.com",
    "sentry.io",
    "datadoghq.com",
    "segment.io",
    "intercom.io",
    "cookiebot.com",
    "onetrust.com",
    "cookielaw.org",
    "usercentrics.eu",
    "usercentrics.com",
    "cookie-script.com",
    "consentmanager.net",
    "didomi.io",
    "sourcepoint.com",
    "quantcast.com",
    "trustarc.com",
    "consensu.org",
    "iubenda.com",
    "cookieyes.com",
    "osano.com",
    "privacymanager.io",
    "amplitude.com",
    "mixpanel.com",
    "posthog.com",
    "newrelic.com",
    "nr-data.net",
    "hubspot.com",
    "hsforms.com",
    "stripe.com",
    "recaptcha.net",
    "hcaptcha.com",
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "cloudflareinsights.com",
)

_NOISE_PATH_RE = re.compile(
    r"(?:/|^)(?:iabtcf|tcf|cmp|vendor-list|headerfooter|footer|header|navbar|navigation|menu|i18n|locales?|translations?|consent|cookies?|privacy|gdpr|manifest\.json|sitemap|favicon)(?:[./?_-]|$)",
    re.IGNORECASE,
)

# Schema keys that identify IAB TCF / cookie-consent vendor records rather than job postings.
_CMP_SCHEMA_KEYS = frozenset({
    "purposes",
    "legintpurposes",
    "specialpurposes",
    "cookieMaxAgeSeconds".lower(),
    "policyurl",
    "gvlspecificationversion",
    "tcfpolicyversion",
    "flexiblepurposes",
    "specialfeatures",
})

# At least one job-domain field must appear on sample items before an endpoint
# is treated as a job feed (prevents nav/footer link lists matching {title, url}).
_JOB_SIGNAL_KEYS = frozenset({
    "company",
    "company_name",
    "companyname",
    "employer",
    "organization",
    "org",
    "location",
    "locationlabel",
    "locationhint",
    "locations",
    "actualcity",
    "city",
    "workplace",
    "remote",
    "salary",
    "salaryresolved",
    "salaryrange",
    "salary_min",
    "salary_max",
    "compensation",
    "description",
    "descriptionplain",
    "summary",
    "joburl",
    "apply_url",
    "applyurl",
    "hostedurl",
    "publishedat",
    "published_at",
    "activefrom",
    "posted_at",
    "dateposted",
    "firstseen",
    "employment",
    "employmenttype",
    "contract",
    "seniority",
    "department",
    "category",
    "experience",
    "skills",
    "technologies",
    "language",
    "detectedlanguage",
    "workmode",
})

_SPEC_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "items_path": {"type": "string"},
        "query_params": {"type": "object", "additionalProperties": {"type": "string"}},
        "fields": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "url": {"type": "string"},
                "url_template": {"type": "string"},
                "company": {"type": "string"},
                "location": {"type": "string"},
                "posted_at": {"type": "string"},
                "salary": {"type": "string"},
                "language": {"type": "string"},
                "description": {"type": "string"},
            },
            "required": ["title"],
        },
        "pagination": {
            "type": "object",
            "properties": {
                "type": {"type": "string", "enum": ["none", "page", "offset"]},
                "param": {"type": "string"},
                "start": {"type": "integer"},
                "step": {"type": "integer"},
                "max_pages": {"type": "integer"},
            },
        },
    },
    "required": ["items_path", "fields"],
}


def _normalize_target_url(raw: str) -> str:
    val = (raw or "").strip()
    if not val:
        raise BadRequest("Board URL is required.")
    if not val.startswith(("http://", "https://")):
        val = f"https://{val}"
    if val.startswith("http://"):
        val = "https://" + val[len("http://"):]
    return val


def _default_sample_inputs(sample_keywords: str, sample_location: str) -> tuple[str, str]:
    kw = (sample_keywords or "").strip()
    loc = (sample_location or "").strip()
    if kw and loc:
        return kw, loc
    try:
        cfg = agent_config_store.load()
        if not kw:
            for p in cfg.profiles:
                if p.enabled:
                    terms = p.title_keywords or p.keywords
                    if terms:
                        kw = terms[0].strip()
                        break
        if not loc and cfg.shared_criteria.location_rules:
            for rule in cfg.shared_criteria.location_rules:
                if rule.areas:
                    loc = rule.areas[0].strip()
                    break
    except Exception:
        pass
    return kw or "Software Engineer", loc or "Germany"


def _extract_rss_links(html: str, base_url: str) -> list[str]:
    found: list[str] = []
    for tag in _LINK_TAG_RE.findall(html):
        attrs: dict[str, str] = {}
        for m in _ATTR_RE.finditer(tag):
            attrs[m.group(1).lower()] = m.group(2) or m.group(3) or m.group(4) or ""
        rel = attrs.get("rel", "").lower()
        typ = attrs.get("type", "").lower()
        href = attrs.get("href", "").strip()
        if href and ("alternate" in rel) and ("rss" in typ or "atom" in typ or "xml" in typ):
            resolved = urljoin(base_url, href)
            if resolved.startswith("https://") and resolved not in found:
                found.append(resolved)
    return found


def _extract_html_api_hints(html: str, base_url: str) -> list[str]:
    parsed_base = urlparse(base_url)
    origin = f"{parsed_base.scheme}://{parsed_base.netloc}"
    found: list[str] = []
    for raw in _API_URL_RE.findall(html):
        low = raw.lower()
        if not any(tok in low for tok in ("job", "search", "posting", "position", "vacanc", "offer", "career")):
            continue
        full = raw if raw.startswith("https://") else urljoin(origin, raw)
        if full not in found:
            found.append(full)
    return found[:4]


def _registrable_domain(host: str) -> str:
    parts = [p for p in (host or "").casefold().split(".") if p]
    if len(parts) <= 2:
        return ".".join(parts)
    if parts[-2] in {"co", "com", "org", "net", "gov", "ac"} and len(parts[-1]) == 2:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def _is_noise_xhr_url(url: str) -> bool:
    if _STATIC_EXT_RE.search(url):
        return True
    parsed = urlparse(url)
    host = (parsed.hostname or "").casefold()
    if any(host == noise or host.endswith(f".{noise}") for noise in _NOISE_HOSTS):
        return True
    if _NOISE_PATH_RE.search(parsed.path or ""):
        return True
    return False


def _looks_like_job_list(rows: list[dict[str, Any]]) -> bool:
    """Reject cookie-consent vendor lists and nav/footer arrays that lack job fields."""
    sample_rows = rows[:5]
    if not sample_rows:
        return False
    all_keys = {str(k).casefold() for row in sample_rows for k in row.keys()}
    if all_keys & _CMP_SCHEMA_KEYS:
        return False
    return bool(all_keys & _JOB_SIGNAL_KEYS)


def _find_job_list(payload: Any, prefix: str = "", depth: int = 0) -> tuple[str, list[dict[str, Any]]] | None:
    """Locate the primary list of dict items inside a JSON payload."""
    if depth > 4:
        return None
    if isinstance(payload, list):
        dicts = [x for x in payload if isinstance(x, dict)]
        if dicts:
            return prefix, dicts
        return None
    if isinstance(payload, dict):
        best: tuple[str, list[dict[str, Any]]] | None = None
        for k, v in payload.items():
            sub_path = f"{prefix}.{k}" if prefix else k
            cand = _find_job_list(v, sub_path, depth + 1)
            if cand and (best is None or len(cand[1]) > len(best[1])):
                best = cand
        return best
    return None


def _pick_key(sample: dict[str, Any], candidates: tuple[str, ...]) -> str:
    lower_map = {k.lower(): k for k in sample.keys()}
    for name in candidates:
        if name in sample and sample[name]:
            return name
        if name.lower() in lower_map and sample[lower_map[name.lower()]]:
            return lower_map[name.lower()]
    return ""


def _heuristic_json_spec(endpoint_url: str, page_url: str, payload: Any) -> BoardApiSpec | None:
    located = _find_job_list(payload)
    if not located:
        return None
    items_path, rows = located
    sample = rows[0]
    title_key = _pick_key(sample, ("title", "name", "jobTitle", "position", "role", "headline"))
    if not title_key:
        return None
    url_key = _pick_key(sample, ("url", "job_url", "absolute_url", "hostedUrl", "applyUrl", "link", "href"))
    slug_key = _pick_key(sample, ("jobUrl", "slug", "id"))
    url_template = ""
    if url_key:
        val = str(sample.get(url_key) or "")
        if not val.startswith(("http://", "https://", "/")):
            slug_key = url_key
            url_key = ""
    if not url_key and slug_key:
        origin = f"{urlparse(page_url).scheme}://{urlparse(page_url).netloc}"
        url_template = f"{origin}/jobs/{{{slug_key}}}"
    if not url_key and not url_template:
        return None

    company_key = _pick_key(sample, ("company", "company_name", "companyName", "organization", "employer"))
    if company_key and isinstance(sample.get(company_key), dict) and "name" in sample[company_key]:
        company_key = f"{company_key}.name"
    loc_key = _pick_key(sample, ("locationLabel", "location", "actualCity", "city", "workplace"))
    date_key = _pick_key(sample, ("publishedAt", "activeFrom", "created_at", "createdAt", "posted_at", "datePosted", "updatedAt"))
    salary_key = _pick_key(sample, ("salaryResolved", "salary", "salaryRange", "compensation"))
    lang_key = _pick_key(sample, ("language", "detectedLanguage", "languageRequirements"))
    desc_key = _pick_key(sample, ("description", "descriptionPlain", "summary", "body"))

    return BoardApiSpec(
        format="json",
        method="GET",
        url=endpoint_url,
        items_path=items_path,
        fields=FieldMapping(
            title=title_key,
            url=url_key,
            url_template=url_template,
            company=company_key,
            location=loc_key,
            posted_at=date_key,
            salary=salary_key,
            language=lang_key,
            description=desc_key,
        ),
        fallback_to_direct=True,
    )


def _compact_sample(payload: Any) -> str:
    located = _find_job_list(payload)
    if located:
        items_path, rows = located
        trimmed_rows = []
        for row in rows[:2]:
            trimmed_rows.append({
                k: (v[:240] + "…" if isinstance(v, str) and len(v) > 240 else v)
                for k, v in list(row.items())[:25]
            })
        summary = {"detected_items_path": items_path, "sample_items": trimmed_rows}
        return json.dumps(summary, ensure_ascii=False)[:4000]
    return json.dumps(payload, ensure_ascii=False)[:3000]


def _synthesize_with_llm(
    endpoint_url: str,
    page_url: str,
    payload: Any,
    provider_factory: Callable[[], Any] | None,
    prior_error: str = "",
) -> BoardApiSpec | None:
    if provider_factory is None:
        return None
    try:
        provider = provider_factory()
    except Exception:
        return None

    system = (
        "You map a public job-board JSON API response into a declarative BoardApiSpec JSON object. "
        "Only output fields present in the sample. Never invent auth headers or cookies. "
        "If the item's URL field is a bare slug (not starting with https:// or /), leave `fields.url` empty "
        "and set `fields.url_template` to a full https:// URL like `https://<host>/jobs/{slugField}`."
    )
    user_msg = (
        f"Board page URL: {page_url}\n"
        f"Endpoint URL: {endpoint_url}\n"
        f"Response sample:\n{_compact_sample(payload)}\n"
    )
    if prior_error:
        user_msg += f"\nPrevious spec failed live verification with: {prior_error}\nFix the field mapping."

    try:
        proposed = provider.extract_json(system, [{"role": "user", "content": user_msg}], _SPEC_JSON_SCHEMA)
    except Exception:
        return None
    if not isinstance(proposed, dict):
        return None

    raw_spec: dict[str, Any] = {
        "format": "json",
        "method": "GET",
        "url": endpoint_url,
        "query_params": proposed.get("query_params") if isinstance(proposed.get("query_params"), dict) else {},
        "items_path": proposed.get("items_path", ""),
        "fields": proposed.get("fields", {}),
        "pagination": proposed.get("pagination") if isinstance(proposed.get("pagination"), dict) else {"type": "none"},
        "fallback_to_direct": True,
    }
    if api_spec_error(raw_spec):
        return None
    return BoardApiSpec.from_dict(raw_spec)


def _try_json_endpoint(
    client: Any,
    endpoint_url: str,
    page_url: str,
    sample_keywords: str,
    sample_location: str,
    provider_factory: Callable[[], Any] | None,
    resolve_host: HostResolver | None,
) -> tuple[BoardApiSpec, dict[str, Any]] | None:
    try:
        resp = safe_request(
            client,
            "GET",
            endpoint_url,
            headers={"User-Agent": DEFAULT_USER_AGENT, "Accept": "application/json"},
            timeout=6.0,
            resolve_host=resolve_host,
        )
    except Exception:
        return None
    if resp.status_code != 200:
        return None
    if detect_waf(resp.status_code, resp.headers, resp.text[:2048]):
        return None
    try:
        payload = json.loads(resp.text)
    except ValueError:
        return None
    located = _find_job_list(payload)
    if not located or not _looks_like_job_list(located[1]):
        return None

    # 1. Try LLM synthesis + up to 1 live-verification retry (reverse-api-engineer verify loop).
    prior_error = ""
    for _ in range(2):
        llm_spec = _synthesize_with_llm(endpoint_url, page_url, payload, provider_factory, prior_error=prior_error)
        if llm_spec is None:
            break
        result = probe_api_spec(llm_spec, sample_keywords, sample_location, client=client, resolve_host=resolve_host)
        if result["ok"]:
            llm_spec.verified_at = datetime.now(timezone.utc).isoformat()
            return llm_spec, result
        prior_error = result.get("error", "0 valid postings extracted")

    # 2. Deterministic heuristic fallback (works even with no LLM configured or LLM miss).
    heur = _heuristic_json_spec(endpoint_url, page_url, payload)
    if heur is not None:
        result = probe_api_spec(heur, sample_keywords, sample_location, client=client, resolve_host=resolve_host)
        if result["ok"]:
            heur.verified_at = datetime.now(timezone.utc).isoformat()
            return heur, result
    return None


def _check_browser_interlock() -> str | None:
    """Return a busy reason string if the browser container is occupied, else None."""
    try:
        sup = supervisor_service.forward_to_supervisor("/status")
        if sup.get("running"):
            return "An agent run is currently active — try Discover API again once it finishes."
    except (Unavailable, Exception):
        # If supervisor isn't reachable (e.g. local dev without agent container),
        # only gate on session-server if it is reachable.
        pass
    try:
        sess = browser_service.forward_to_session_server("/session")
        if sess.get("open"):
            return "An attended browser sign-in session is currently open — close it before running browser API discovery."
    except (Unavailable, UpstreamRefused, Exception):
        pass
    return None


def _parse_mcp_body(text: str, content_type: str) -> dict[str, Any] | None:
    if not text.strip():
        return None
    if "text/event-stream" in content_type.lower():
        data_lines = [ln[5:].strip() for ln in text.splitlines() if ln.startswith("data:")]
        return json.loads(data_lines[-1]) if data_lines else None
    return json.loads(text)


def _capture_browser_xhr_urls(target_url: str) -> list[str]:
    """Open ``target_url`` via the sibling ``browser`` @playwright/mcp server and return candidate XHR URLs."""
    import httpx

    port = os.environ.get("BROWSER_MCP_PORT", "8931")
    mcp_url = os.environ.get("BROWSER_MCP_URL", f"http://browser:{port}/mcp")
    session_id: str | None = None

    def _rpc(client: httpx.Client, payload: dict[str, Any]) -> dict[str, Any] | None:
        nonlocal session_id
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if session_id:
            headers["Mcp-Session-Id"] = session_id
        r = client.post(mcp_url, json=payload, headers=headers, timeout=20.0)
        if r.status_code >= 400:
            return None
        sid = r.headers.get("mcp-session-id")
        if sid:
            session_id = sid
        return _parse_mcp_body(r.text, r.headers.get("content-type", ""))

    urls: list[str] = []
    with httpx.Client() as client:
        try:
            init = _rpc(client, {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "truthcv-board-discovery", "version": "1.0"},
                },
            })
            if not init or "result" not in init:
                return []
            _rpc(client, {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
            _rpc(client, {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "browser_navigate", "arguments": {"url": target_url}}})
            _rpc(client, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "browser_wait_for", "arguments": {"time": 3}}})
            net = _rpc(client, {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "browser_network_requests", "arguments": {}}})
            content = (net or {}).get("result", {}).get("content", [])
            raw_text = "\n".join(c.get("text", "") for c in content if isinstance(c, dict))
            for candidate in _HTTPS_URL_RE.findall(raw_text):
                clean = candidate.rstrip(".,);]")
                if _is_noise_xhr_url(clean):
                    continue
                if clean not in urls:
                    urls.append(clean)
        except Exception:
            return []
        finally:
            if session_id:
                try:
                    client.delete(mcp_url, headers={"Mcp-Session-Id": session_id}, timeout=5.0)
                except Exception:
                    pass

    target_domain = _registrable_domain(urlparse(target_url).hostname or "")

    # Prioritize same-site URLs and URLs with api/job/search/graphql keywords first.
    def _rank(u: str) -> int:
        low = u.lower()
        score = 0
        if target_domain and _registrable_domain(urlparse(u).hostname or "") == target_domain:
            score -= 4
        if "/api" in low or "api." in low or "rest." in low:
            score -= 3
        if any(k in low for k in ("job", "search", "posting", "position", "vacanc", "graphql")):
            score -= 2
        return score

    urls.sort(key=_rank)
    return urls[:8]


def _result(
    *,
    status: str,
    recommended_mode: str,
    note: str,
    spec: BoardApiSpec | None = None,
    probe: dict[str, Any] | None = None,
    discovery_tier: str = "",
) -> dict[str, Any]:
    return {
        "status": status,
        "recommended_mode": recommended_mode,
        "spec": spec.to_dict() if spec is not None else None,
        "sample_postings": (probe or {}).get("sample_postings", []),
        "total_found": (probe or {}).get("total_found", 0),
        "note": note,
        "discovery_tier": discovery_tier,
    }


def discover_board_api(
    url: str,
    *,
    search_url: str = "",
    sample_keywords: str = "",
    sample_location: str = "",
    allow_browser_probe: bool = True,
    client: Any = None,
    resolve_host: HostResolver | None = None,
    provider_factory: Callable[[], Any] | None = None,
    browser_capture: Callable[[str], list[str]] | None = None,
    interlock_check: Callable[[], str | None] | None = None,
) -> dict[str, Any]:
    """Discover and live-verify a declarative JSON or RSS API recipe for ``url``."""
    import httpx

    target_url = _normalize_target_url(url)
    kw, loc = _default_sample_inputs(sample_keywords, sample_location)
    probe_url = (
        search_url.replace("{keywords}", kw).replace("{location}", loc)
        if search_url.strip()
        else target_url
    )

    try:
        assert_public_url(target_url, resolve_host=resolve_host)
        if probe_url != target_url:
            assert_public_url(probe_url, resolve_host=resolve_host)
    except ValueError as exc:
        raise BadRequest(str(exc)) from exc

    prov_factory = provider_factory
    owns_client = client is None
    http_client = client or httpx.Client()

    try:
        # --- Tier 1: Fast HTTP / RSS / common JSON probe (no browser needed) ---
        try:
            page_resp = safe_request(
                http_client,
                "GET",
                probe_url,
                headers={"User-Agent": DEFAULT_USER_AGENT, "Accept": "text/html,application/xhtml+xml,*/*;q=0.8"},
                timeout=8.0,
                resolve_host=resolve_host,
            )
        except ValueError as exc:
            raise BadRequest(str(exc)) from exc
        except httpx.HTTPError as exc:
            return _result(
                status="not_found",
                recommended_mode="direct",
                note=f"Could not reach {probe_url} ({type(exc).__name__}) — keep Direct browser mode.",
                discovery_tier="http",
            )

        html = page_resp.text
        waf = detect_waf(page_resp.status_code, page_resp.headers, html[:4096])
        if waf:
            return _result(
                status="cloudflare_blocked",
                recommended_mode="direct",
                note=f"{waf.title()} protection detected (HTTP {page_resp.status_code}) — plain HTTP API replay will be blocked; use Direct browser mode.",
                discovery_tier="http",
            )

        final_url = page_resp.final_url
        parsed = urlparse(final_url)
        origin = f"{parsed.scheme}://{parsed.netloc}"

        # 1a. Probe common JSON endpoints + HTML /api/ hints first (richer than RSS when both exist).
        json_candidates = _extract_html_api_hints(html, final_url)
        for path in _COMMON_JSON_PATHS:
            full = urljoin(origin, path)
            if full not in json_candidates:
                json_candidates.append(full)

        for cand_url in json_candidates:
            found = _try_json_endpoint(http_client, cand_url, final_url, kw, loc, prov_factory, resolve_host)
            if found:
                spec, probe = found
                return _result(
                    status="discovered",
                    recommended_mode="api",
                    spec=spec,
                    probe=probe,
                    note=f"Discovered live JSON API ({spec.url}) returning {probe['total_found']} postings.",
                    discovery_tier="http_json",
                )

        # 1b. Probe <link rel="alternate"> RSS/Atom links + common RSS paths.
        rss_candidates = _extract_rss_links(html, final_url)
        for path in _COMMON_RSS_PATHS:
            full = urljoin(origin, path)
            if full not in rss_candidates:
                rss_candidates.append(full)

        for rss_url in rss_candidates:
            rss_spec = BoardApiSpec(format="rss", method="GET", url=rss_url, fallback_to_direct=True)
            probe = probe_api_spec(rss_spec, kw, loc, client=http_client, resolve_host=resolve_host)
            if probe["ok"]:
                rss_spec.verified_at = datetime.now(timezone.utc).isoformat()
                return _result(
                    status="discovered",
                    recommended_mode="api",
                    spec=rss_spec,
                    probe=probe,
                    note=f"Discovered live RSS/Atom feed ({rss_url}) returning {probe['total_found']} postings.",
                    discovery_tier="http_rss",
                )

        # --- Tier 2: Browser XHR capture via @playwright/mcp ---
        if not allow_browser_probe:
            return _result(
                status="not_found",
                recommended_mode="direct",
                note="No public JSON or RSS endpoint found via HTTP probe — enable browser XHR probe or use Direct mode.",
                discovery_tier="http",
            )

        busy_reason = (interlock_check or _check_browser_interlock)()
        if busy_reason:
            return _result(
                status="browser_busy",
                recommended_mode="direct",
                note=busy_reason,
                discovery_tier="browser_xhr",
            )

        captured_urls = (browser_capture or _capture_browser_xhr_urls)(probe_url)
        seen = set(json_candidates)
        for xhr_url in captured_urls:
            if xhr_url in seen or _is_noise_xhr_url(xhr_url):
                continue
            seen.add(xhr_url)
            found = _try_json_endpoint(http_client, xhr_url, final_url, kw, loc, prov_factory, resolve_host)
            if found:
                spec, probe = found
                return _result(
                    status="discovered",
                    recommended_mode="api",
                    spec=spec,
                    probe=probe,
                    note=f"Discovered live JSON API from browser network traffic ({spec.url}) returning {probe['total_found']} postings.",
                    discovery_tier="browser_xhr",
                )

        return _result(
            status="not_found",
            recommended_mode="direct",
            note="No public JSON or RSS job feed was found — Direct browser mode is recommended.",
            discovery_tier="browser_xhr",
        )
    finally:
        if owns_client:
            http_client.close()


def test_board_api(
    spec_dict: dict[str, Any],
    *,
    sample_keywords: str = "",
    sample_location: str = "",
    client: Any = None,
    resolve_host: HostResolver | None = None,
) -> dict[str, Any]:
    """Validate and live-test a user-provided or discovered ``BoardApiSpec``."""
    err = api_spec_error(spec_dict)
    if err:
        raise BadRequest(err)
    kw, loc = _default_sample_inputs(sample_keywords, sample_location)
    spec = BoardApiSpec.from_dict(spec_dict)
    return probe_api_spec(spec, kw, loc, client=client, resolve_host=resolve_host)
