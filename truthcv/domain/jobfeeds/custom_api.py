"""Custom job-board declarative JSON & RSS/Atom feed executor.

Executes a validated ``BoardApiSpec`` against a custom job board's public JSON
or RSS/Atom endpoint, returning a ``FeedResult`` matching the exact contract of
``arbeitnow.py``, ``remoterocketship.py``, and ``ats.py`` (never raises).

Also provides ``test_api_spec`` for live verification during board discovery and
UI editing (borrowing ``reverse-api-engineer``'s live-verify pattern without
executing arbitrary generated code).
"""

from __future__ import annotations

import email.utils
import json
import re
import time
import xml.etree.ElementTree as ET
from collections.abc import Sequence
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from typing import Any
from urllib.parse import urljoin, urlparse

from truthcv.domain.agentconfig.boards import resolve_domain
from truthcv.domain.agentconfig.store import JobProfile
from truthcv.domain.agentconfig.workmode import SharedCriteria, legacy_locations
from truthcv.domain.jobfeeds import FeedPosting, FeedResult
from truthcv.domain.jobfeeds.api_spec import (
    BoardApiSpec,
    DEFAULT_TIMEOUT_SECONDS,
    HostResolver,
    SafeHttpResponse,
    api_spec_error,
    extract_path,
    render_url_template,
    safe_request,
)

__all__ = ["fetch_custom_board", "probe_api_spec", "detect_waf"]

TIMEOUT_SECONDS = DEFAULT_TIMEOUT_SECONDS
BUDGET_SECONDS = 20.0
MAX_POSTINGS_PER_BOARD = 100
MAX_QUERIES_PER_BOARD = 4
MAX_DESCRIPTION_CHARS = 12_000

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_ATOM_NS = "{http://www.w3.org/2005/Atom}"
_LANGUAGE_ALIASES = {
    "en": "english",
    "eng": "english",
    "english": "english",
    "de": "german",
    "deu": "german",
    "ger": "german",
    "german": "german",
    "deutsch": "german",
    "fr": "french",
    "french": "french",
    "es": "spanish",
    "spanish": "spanish",
    "nl": "dutch",
    "dutch": "dutch",
    "it": "italian",
    "italian": "italian",
    "pt": "portuguese",
    "portuguese": "portuguese",
}


class _HtmlStripper(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self._parts.append(data)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in ("p", "br", "li", "div", "h1", "h2", "h3", "h4", "tr"):
            self._parts.append("\n")

    def text(self) -> str:
        raw = "".join(self._parts)
        lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in raw.splitlines()]
        return "\n".join(ln for ln in lines if ln)


def _clean_description(raw: Any) -> str:
    if raw is None:
        return ""
    text = str(raw).strip()
    if not text:
        return ""
    if "<" in text and ">" in text:
        stripper = _HtmlStripper()
        try:
            stripper.feed(text)
            text = stripper.text()
        except Exception:
            text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text[:MAX_DESCRIPTION_CHARS]


def detect_waf(status_code: int, headers: dict[str, str], body_preview: str) -> str | None:
    """Return a short WAF name when a response looks like a bot/WAF block, else None."""
    low = body_preview.lower()
    if "cf-mitigated" in headers or "just a moment..." in low or "challenge-platform" in low or "cf-turnstile" in low:
        return "cloudflare"
    if "x-datadome" in headers or "datadome" in headers.get("server", "").lower() or "geo.captcha-delivery.com" in low:
        return "datadome"
    if status_code == 403 and "cloudflare" in headers.get("server", "").lower():
        return "cloudflare"
    return None


def _parse_datetime(value: Any) -> datetime | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1e12:
            ts /= 1000.0
        try:
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    if raw.isdigit():
        return _parse_datetime(int(raw))
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(raw)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _within_age(raw_date: Any, max_posting_age_days: int | None, now: datetime) -> bool:
    if not isinstance(max_posting_age_days, int) or isinstance(max_posting_age_days, bool):
        return True
    if max_posting_age_days < 1 or max_posting_age_days > 365:
        return True
    posted = _parse_datetime(raw_date)
    if posted is None:
        return True
    return posted >= now - timedelta(days=max_posting_age_days)


def _format_iso_date(raw_date: Any) -> str:
    dt = _parse_datetime(raw_date)
    return dt.date().isoformat() if dt else ""


def _stringify(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, list):
        parts = [_stringify(v) for v in value]
        return ", ".join(p for p in parts if p)
    if isinstance(value, dict):
        for key in ("formatted", "label", "name", "text", "value"):
            if key in value and isinstance(value[key], str):
                return value[key].strip()
    return ""


def _render_str(template: str, vars_map: dict[str, str]) -> str:
    out = template
    for key, val in vars_map.items():
        out = out.replace(f"{{{key}}}", val)
    return out


def _render_body(value: Any, vars_map: dict[str, str]) -> Any:
    if isinstance(value, str):
        return _render_str(value, vars_map)
    if isinstance(value, list):
        return [_render_body(v, vars_map) for v in value]
    if isinstance(value, dict):
        return {k: _render_body(v, vars_map) for k, v in value.items()}
    return value


def _spec_uses_keywords(spec: BoardApiSpec) -> bool:
    if "{keywords}" in spec.url:
        return True
    if any("{keywords}" in v for v in spec.query_params.values()):
        return True
    if spec.body_template is not None and "{keywords}" in json.dumps(spec.body_template):
        return True
    return False


def _has_job_path(url: str) -> bool:
    parsed = urlparse(url)
    return parsed.scheme in ("http", "https") and bool(parsed.hostname) and parsed.path not in ("", "/")


def _extract_json_items(payload: Any, spec: BoardApiSpec, base_url: str) -> tuple[list[dict[str, Any]], str | None]:
    raw_items = extract_path(payload, spec.items_path) if spec.items_path else payload
    if not isinstance(raw_items, list):
        return [], "JSON response did not contain a list at items_path."
    items: list[dict[str, Any]] = []
    f = spec.fields
    for row in raw_items:
        if not isinstance(row, dict):
            continue
        title = _stringify(extract_path(row, f.title))
        url = ""
        if f.url:
            raw_url = _stringify(extract_path(row, f.url))
            if raw_url.startswith("/"):
                raw_url = urljoin(base_url, raw_url)
            url = raw_url
        if not url and f.url_template:
            url = render_url_template(f.url_template, row, base_url)
        if not title or not url or not _has_job_path(url):
            continue
        items.append({
            "title": title,
            "url": url,
            "company": _stringify(extract_path(row, f.company)) if f.company else "",
            "location": _stringify(extract_path(row, f.location)) if f.location else "",
            "posted_at_raw": extract_path(row, f.posted_at) if f.posted_at else None,
            "salary": _stringify(extract_path(row, f.salary)) if f.salary else "",
            "language": _stringify(extract_path(row, f.language)) if f.language else "",
            "description": _clean_description(extract_path(row, f.description)) if f.description else "",
            "raw_tags": _stringify(row.get("tags") or row.get("technologies") or row.get("filterTags") or ""),
        })
    return items, None


def _extract_rss_items(xml_text: str, base_url: str) -> tuple[list[dict[str, Any]], str | None]:
    # Reject DOCTYPE / ENTITY declarations to avoid XML entity expansion issues.
    if "<!DOCTYPE" in xml_text[:2048].upper() or "<!ENTITY" in xml_text[:2048].upper():
        return [], "RSS feed contained disallowed XML DTD/ENTITY declarations."
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as exc:
        return [], f"Could not parse RSS/Atom XML: {exc}"

    entries = root.findall(".//item")
    is_atom = False
    if not entries:
        entries = root.findall(f".//{_ATOM_NS}entry")
        is_atom = True

    items: list[dict[str, Any]] = []
    for entry in entries:
        if is_atom:
            title = (entry.findtext(f"{_ATOM_NS}title") or "").strip()
            link_el = entry.find(f"{_ATOM_NS}link[@rel='alternate']") or entry.find(f"{_ATOM_NS}link")
            url = (link_el.get("href", "") if link_el is not None else "").strip()
            pub = entry.findtext(f"{_ATOM_NS}updated") or entry.findtext(f"{_ATOM_NS}published") or ""
            desc = entry.findtext(f"{_ATOM_NS}content") or entry.findtext(f"{_ATOM_NS}summary") or ""
            company = (entry.findtext(f"{_ATOM_NS}author/{_ATOM_NS}name") or "").strip()
            cats = [c.get("term", "") for c in entry.findall(f"{_ATOM_NS}category") if c.get("term")]
        else:
            title = (entry.findtext("title") or "").strip()
            url = (entry.findtext("link") or "").strip()
            pub = entry.findtext("pubDate") or entry.findtext("{http://purl.org/dc/elements/1.1/}date") or ""
            desc = (
                entry.findtext("{http://purl.org/rss/1.0/modules/content/}encoded")
                or entry.findtext("description")
                or ""
            )
            company = (entry.findtext("author") or entry.findtext("{http://purl.org/dc/elements/1.1/}creator") or "").strip()
            cats = [(c.text or "").strip() for c in entry.findall("category") if c.text]

        if url.startswith("/"):
            url = urljoin(base_url, url)
        if not title or not url or not _has_job_path(url):
            continue
        items.append({
            "title": title,
            "url": url,
            "company": company,
            "location": "",
            "posted_at_raw": pub,
            "salary": "",
            "language": "",
            "description": _clean_description(desc),
            "raw_tags": ", ".join(c for c in cats if c),
        })
    return items, None


def _normalize_language(raw: str) -> str:
    low = raw.strip().casefold()
    if low in _LANGUAGE_ALIASES:
        return _LANGUAGE_ALIASES[low]
    for token in re.split(r"[,;/\s]+", low):
        if token in _LANGUAGE_ALIASES:
            return _LANGUAGE_ALIASES[token]
    return low


def _language_compatible(item_lang: str, profile_lang: str | None) -> bool:
    if not item_lang or not profile_lang or not profile_lang.strip():
        return True
    want = _normalize_language(profile_lang)
    # Multi-language field like "English, German" -> compatible if desired language is listed.
    parts = {_normalize_language(p) for p in re.split(r"[,;/]+", item_lang) if p.strip()}
    return not parts or want in parts


def _profile_matches_item(
    item: dict[str, Any],
    profile: JobProfile,
    shared: SharedCriteria,
    *,
    require_keyword: bool,
) -> bool:
    title_low = item["title"].casefold()
    if any(r.strip().casefold() in title_low for r in shared.rejected_role_types if r.strip()):
        return False
    if not _language_compatible(item.get("language", ""), profile.working_language):
        return False
    if require_keyword:
        keywords = [k.strip().casefold() for k in (profile.title_keywords or profile.keywords) if k.strip()]
        if not keywords:
            return False
        haystack = f"{title_low} {item.get('raw_tags', '').casefold()}"
        if not any(kw in haystack for kw in keywords):
            return False
    return True


def _fetch_one_page(
    client: Any,
    spec: BoardApiSpec,
    vars_map: dict[str, str],
    remaining: float,
    resolve_host: HostResolver | None,
) -> tuple[list[dict[str, Any]] | None, int | None, str | None, str | None]:
    """Fetch and parse one page. Returns (items, status_code, waf, error)."""
    import httpx

    req_url = _render_str(spec.url, vars_map)
    params = {k: _render_str(v, vars_map) for k, v in spec.query_params.items()}
    if spec.pagination.type != "none" and spec.pagination.param:
        page_key = "page" if spec.pagination.type == "page" else "offset"
        if f"{{{page_key}}}" not in spec.url and not any(f"{{{page_key}}}" in v for v in spec.query_params.values()):
            params[spec.pagination.param] = vars_map[page_key]

    body = _render_body(spec.body_template, vars_map) if spec.body_template is not None else None
    headers = {"User-Agent": DEFAULT_USER_AGENT, **spec.headers}
    if spec.format == "json":
        headers.setdefault("Accept", "application/json")
    else:
        headers.setdefault("Accept", "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9")

    try:
        resp: SafeHttpResponse = safe_request(
            client,
            spec.method,
            req_url,
            params=params or None,
            json_body=body,
            headers=headers,
            timeout=min(TIMEOUT_SECONDS, max(remaining, 0.5)),
            resolve_host=resolve_host,
        )
    except ValueError as exc:
        return None, None, None, str(exc)
    except httpx.HTTPError as exc:
        return None, None, None, f"HTTP request failed: {type(exc).__name__}."

    text = resp.text
    waf = detect_waf(resp.status_code, resp.headers, text[:4096])
    if waf:
        return None, resp.status_code, waf, f"Blocked by {waf} (HTTP {resp.status_code}) — use Direct browser mode."
    if resp.status_code != 200:
        return None, resp.status_code, None, f"Board API returned HTTP {resp.status_code}."

    if spec.format == "rss":
        items, err = _extract_rss_items(text, resp.final_url)
        return (None, resp.status_code, None, err) if err else (items, resp.status_code, None, None)

    try:
        payload = json.loads(text)
    except ValueError:
        return None, resp.status_code, None, "Board API did not return valid JSON."
    items, err = _extract_json_items(payload, spec, resp.final_url)
    return (None, resp.status_code, None, err) if err else (items, resp.status_code, None, None)


def _to_posting(item: dict[str, Any], profile_name: str, source_label: str) -> FeedPosting:
    return FeedPosting(
        profile=profile_name,
        source=source_label,
        title=item["title"],
        company=item.get("company", ""),
        url=item["url"],
        salary_range=item.get("salary", ""),
        posted_at=_format_iso_date(item.get("posted_at_raw")),
        description=item.get("description", ""),
    )


def _build_query_plan(
    spec: BoardApiSpec,
    profiles: Sequence[JobProfile],
    shared: SharedCriteria,
) -> list[tuple[str, str, list[JobProfile]]]:
    """Return ``[(keywords, location, matching_profiles), ...]``."""
    eligible = [p for p in profiles if p.enabled and (p.title_keywords or p.keywords)]
    if not eligible:
        return []
    if not _spec_uses_keywords(spec):
        return [("", "", eligible)]

    locations = legacy_locations(shared.location_rules)
    default_loc = locations[0] if locations else ""
    plan: list[tuple[str, str, list[JobProfile]]] = []
    seen_kw: set[str] = set()
    for profile in eligible:
        terms = [t.strip() for t in (profile.title_keywords or profile.keywords) if t.strip()]
        if not terms:
            continue
        kw = terms[0]
        if kw.casefold() in seen_kw:
            continue
        seen_kw.add(kw.casefold())
        plan.append((kw, default_loc, [profile]))
        if len(plan) >= MAX_QUERIES_PER_BOARD:
            break
    return plan


def fetch_custom_board(
    board_source: str,
    spec: BoardApiSpec,
    profiles: Sequence[JobProfile],
    max_posting_age_days: int | None = None,
    now: datetime | None = None,
    deadline: float | None = None,
    *,
    shared: SharedCriteria,
    client: Any = None,
    resolve_host: HostResolver | None = None,
) -> FeedResult:
    """Fetch postings from one custom API/RSS board. Never raises."""
    import httpx

    err = api_spec_error(spec)
    if err:
        return FeedResult(error=f"{board_source}: invalid api_spec ({err})")

    plan = _build_query_plan(spec, profiles, shared)
    if not plan:
        return FeedResult()

    source_label = resolve_domain(board_source) or board_source
    parameterized = _spec_uses_keywords(spec)
    moment = now or datetime.now(timezone.utc)
    end = deadline if deadline is not None else time.monotonic() + BUDGET_SECONDS
    max_pages = 1 if spec.pagination.type == "none" else min(spec.pagination.max_pages, 3)

    postings: list[FeedPosting] = []
    seen_urls: set[str] = set()
    errors: list[str] = []

    owns_client = client is None
    http_client = client or httpx.Client()
    try:
        for kw, loc, target_profiles in plan:
            for page_idx in range(max_pages):
                remaining = end - time.monotonic()
                if remaining <= 0.2 or len(postings) >= MAX_POSTINGS_PER_BOARD:
                    break
                page_val = spec.pagination.start + page_idx * spec.pagination.step
                vars_map = {
                    "keywords": kw,
                    "location": loc,
                    "page": str(page_val),
                    "offset": str(page_val),
                }
                items, _, _, page_err = _fetch_one_page(http_client, spec, vars_map, remaining, resolve_host)
                if page_err:
                    errors.append(f"{source_label}: {page_err}")
                    break
                if not items:
                    break

                for item in items:
                    if len(postings) >= MAX_POSTINGS_PER_BOARD:
                        break
                    if not _within_age(item.get("posted_at_raw"), max_posting_age_days, moment):
                        continue
                    for prof in target_profiles:
                        if not _profile_matches_item(item, prof, shared, require_keyword=not parameterized):
                            continue
                        if item["url"] in seen_urls:
                            break
                        seen_urls.add(item["url"])
                        postings.append(_to_posting(item, prof.name, source_label))
                        break
    except Exception as exc:  # pragma: no cover - defensive never-raise floor
        errors.append(f"{source_label}: unexpected error ({type(exc).__name__})")
    finally:
        if owns_client:
            http_client.close()

    return FeedResult(postings=postings, error=" ".join(dict.fromkeys(errors)))


def probe_api_spec(
    spec: BoardApiSpec,
    sample_keywords: str = "Software Engineer",
    sample_location: str = "Germany",
    *,
    client: Any = None,
    resolve_host: HostResolver | None = None,
) -> dict[str, Any]:
    """Run one live page against ``spec`` and return extracted sample postings."""
    import httpx

    err = api_spec_error(spec)
    if err:
        return {
            "ok": False,
            "status_code": None,
            "waf_detected": None,
            "total_found": 0,
            "sample_postings": [],
            "error": err,
        }

    vars_map = {
        "keywords": sample_keywords.strip() or "Software Engineer",
        "location": sample_location.strip() or "Germany",
        "page": str(spec.pagination.start),
        "offset": str(spec.pagination.start),
    }

    owns_client = client is None
    http_client = client or httpx.Client()
    try:
        items, status_code, waf, fetch_err = _fetch_one_page(
            http_client, spec, vars_map, TIMEOUT_SECONDS, resolve_host
        )
    finally:
        if owns_client:
            http_client.close()

    if fetch_err or items is None:
        return {
            "ok": False,
            "status_code": status_code,
            "waf_detected": waf,
            "total_found": 0,
            "sample_postings": [],
            "error": fetch_err or "No items returned.",
        }

    samples = [
        {
            "title": it["title"],
            "company": it.get("company", ""),
            "url": it["url"],
            "location": it.get("location", ""),
            "posted_at": _format_iso_date(it.get("posted_at_raw")),
            "has_description": len(it.get("description", "")) >= 400,
        }
        for it in items[:5]
    ]
    return {
        "ok": len(items) > 0,
        "status_code": status_code,
        "waf_detected": waf,
        "total_found": len(items),
        "sample_postings": samples,
        "error": "" if items else "Endpoint responded 200 OK but matched 0 valid postings.",
    }
