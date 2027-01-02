from __future__ import annotations

import re
from dataclasses import dataclass
from email.utils import getaddresses, parseaddr
from urllib.parse import urlparse

from truthcv.domain.truth.emailalias import ALIAS_PREFIX, company_slug
from truthcv.infra.identity.company import company_identity_key


@dataclass
class MatchResult:
    application_id: str
    application_label: str
    confidence: str
    evidence: list[str]


def _sender_email(sender: str) -> str:
    return parseaddr(sender)[1].strip().lower()


def sender_domain(sender: str) -> str:
    email = _sender_email(sender)
    return email.partition("@")[2]


def _normalize(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()


def _domain_parts(value: str) -> list[str]:
    parsed = urlparse(value if "://" in value else f"https://{value}")
    host = (parsed.netloc or parsed.path).lower().strip()
    if host.startswith("www."):
        host = host[4:]
    return [host] if host else []


MIN_COMPANY_TOKEN_LEN = 3

_COMPANY_STOPWORDS = frozenset(
    {
        "the", "a", "an", "and", "und", "of", "for", "der", "die", "das", "le", "la", "el", "de",
        "von", "van", "at", "in", "on",
        "gmbh", "mbh", "ag", "se", "kg", "ug", "ltd", "limited", "inc", "llc", "corp", "corporation",
        "co", "plc", "bv", "nv", "sa", "sas", "srl", "spa", "oy", "ab", "as", "aps", "kft", "pty",
        "group", "gruppe", "holding", "holdings", "company", "international", "germany", "deutschland",
        "europe", "global", "technologies", "technology", "solutions", "services", "systems",
        "digital", "labs", "team", "hiring", "careers", "jobs",
    }
)


# Distinctive short names MIN_COMPANY_TOKEN_LEN would otherwise discard.
_SHORT_COMPANY_ALLOWLIST = frozenset({"hp", "ey", "bp", "ge", "3m", "o2", "vw", "db"})


def _company_token(company: str) -> str:
    """First distinctive word of a company name, or "" when none exists.

    Allowlisted short names (e.g. "EY", "HP") are returned as-is. Otherwise
    skips stopwords (articles, legal forms, generic words) and tokens shorter
    than MIN_COMPANY_TOKEN_LEN, so "The Quality Group GmbH" yields "quality"
    rather than "the", which would substring-match nearly any message.
    """
    for token in _normalize(company).split():
        if token in _SHORT_COMPANY_ALLOWLIST:
            return token
        if token not in _COMPANY_STOPWORDS and len(token) >= MIN_COMPANY_TOKEN_LEN:
            return token
    return ""


SCORE_TRACKING_ALIAS = 10
SCORE_SENDER_DOMAIN = 6
SCORE_ATS_PLATFORM = 4
SCORE_COMPANY = 2
SCORE_ROLE = 2
HIGH_THRESHOLD = 8
MEDIUM_THRESHOLD = 6
MIN_ROLE_LEN = 3

# Hiring-platform (ATS) family -> sender/host suffixes. personio and recruitee are best guesses.
_ATS_FAMILIES: dict[str, tuple[str, ...]] = {
    "greenhouse": ("greenhouse.io", "greenhouse-mail.io"),
    "lever": ("lever.co",),
    "workable": ("workable.com", "workablemail.com"),
    "smartrecruiters": ("smartrecruiters.com",),
    "teamtailor": ("teamtailor.com", "teamtailor-mail.com"),
    "join": ("join.com",),
    "ashby": ("ashbyhq.com",),
    "personio": ("personio.de", "personio.com"),
    "recruitee": ("recruitee.com",),
    "workday": ("myworkday.com", "myworkdayjobs.com"),
}

# Shared job-board / aggregator / portal domains that never identify a single
# employer. Excluding them from `_app_domains` and sender-domain scoring keeps
# job alerts (e.g. LinkedIn / Haystack digests) from matching unrelated apps.
_SHARED_PLATFORMS: tuple[str, ...] = (
    "linkedin.com",
    "haystackapp.io",
    "arbeitsagentur.de",
    "indeed.com",
    "indeedemail.com",
    "stepstone.de",
    "xing.com",
    "himalayas.app",
    "huzzle.app",
    "glassdoor.com",
    "welcometothejungle.com",
    "otta.com",
    "adzuna.de",
    "adzuna.com",
    "remoterocketship.com",
    "arbeitnow.com",
    "wearedevelopers.com",
    "ziprecruiter.com",
    "monster.com",
    "monster.de",
    "wellfound.com",
    "angel.co",
    "ycombinator.com",
    "workatastartup.com",
    "get-in-it.de",
    "honeypot.io",
    "instaffo.com",
    "jobleads.com",
)

# Automated job-alert / digest addresses that never carry real employer replies.
_NOISE_SENDERS: frozenset[str] = frozenset(
    {
        "jobalerts-noreply@linkedin.com",
        "jobs-listings@linkedin.com",
        "matches@updates.haystackapp.io",
        "alerts@remoterocketship.com",
        "mitteilungsservice@arbeitsagentur.de",
    }
)

_NOISE_SUBJECT_RE = re.compile(
    r"\b(?:your job alert|new jobs? matched|jobs? matching your|recommended jobs?|weekly job digest)\b",
    re.IGNORECASE,
)


def is_shared_platform(host: str) -> bool:
    """True when host belongs to a multi-employer job board or aggregator."""
    h = (host or "").strip().lower()
    if not h:
        return False
    return any(h == p or h.endswith(f".{p}") for p in _SHARED_PLATFORMS)


def is_noise_sender(sender: str, subject: str = "") -> bool:
    """True for automated job-alert/digest senders that are never employer replies."""
    email = _sender_email(sender)
    if email in _NOISE_SENDERS:
        return True
    dom = sender_domain(sender)
    if is_shared_platform(dom) and _NOISE_SUBJECT_RE.search(subject or ""):
        return True
    return False


def is_shared_platform_evidence(evidence: list[str]) -> bool:
    """True when a legacy suggestion matched solely via a shared job-board domain."""
    prefix = "sender domain matched "
    for line in evidence or []:
        if line.startswith(prefix):
            dom = line[len(prefix) :].strip().lower()
            if is_shared_platform(dom):
                return True
    return False


def _ats_family(host: str) -> str:
    """ATS family whose suffix equals or parents the host, or "" when none."""
    for family, suffixes in _ATS_FAMILIES.items():
        if any(host == s or host.endswith(f".{s}") for s in suffixes):
            return family
    return ""


def _app_hosts(app) -> set[str]:
    """Raw hosts of the application's website and application_url."""
    hosts = set(_domain_parts(getattr(app, "website", "")))
    hosts.update(_domain_parts(getattr(app, "application_url", "")))
    return {h for h in hosts if h}


def _app_domains(app) -> set[str]:
    domains = {h for h in _app_hosts(app) if not is_shared_platform(h)}
    token = _company_token(getattr(app, "company", ""))
    if token:
        domains.add(token)
    return domains


def _contains_term(haystack: str, needle: str) -> bool:
    if not haystack or not needle:
        return False
    return needle in haystack


def _is_short_token(token: str) -> bool:
    """True when the token is shorter than MIN_COMPANY_TOKEN_LEN."""
    return len(token) < MIN_COMPANY_TOKEN_LEN


def _contains_word(haystack: str, needle: str) -> bool:
    """True when needle appears in the normalized haystack as a whole word."""
    if not haystack or not needle:
        return False
    return f" {needle} " in f" {haystack} "


def _domain_matches(d: str, domain: str) -> bool:
    """Match an app domain term to a sender domain; short terms need an exact label."""
    if _is_short_token(d):
        return d in domain.split(".")
    return d == domain or d in domain or domain in d


def _score_domain(app, domain: str, family: str) -> tuple[int, list[str]]:
    """Sender-domain (+6, ATS & shared-platform hosts excluded) or same-ATS-platform (+4) score."""
    hosts = _app_hosts(app)
    token = _company_token(getattr(app, "company", ""))
    domains = {
        h for h in hosts if not _ats_family(h) and not is_shared_platform(h)
    } | ({token} if token else set())
    if domain and not is_shared_platform(domain) and any(_domain_matches(d, domain) for d in domains):
        return SCORE_SENDER_DOMAIN, [f"sender domain matched {domain}"]
    if family and any(_ats_family(h) == family for h in hosts):
        return SCORE_ATS_PLATFORM, [f"hiring platform matched {family}"]
    return 0, []


def _score_text(app, text: str) -> tuple[int, list[str], int]:
    """Company/role keyword score, evidence, and the number of keyword kinds matched."""
    score, hits = 0, 0
    evidence: list[str] = []
    company = _company_token(getattr(app, "company", ""))
    contains = _contains_word if _is_short_token(company) else _contains_term
    if contains(text, company):
        score += SCORE_COMPANY
        hits += 1
        evidence.append(f"company keyword matched {company}")
    role = _normalize(getattr(app, "role", ""))
    if len(role) >= MIN_ROLE_LEN and _contains_term(text, role):
        score += SCORE_ROLE
        hits += 1
        evidence.append("role keyword matched")
    return score, evidence, hits


def _confidence(score: int, both_matched: bool) -> str:
    """high/medium by threshold; company+role together floor at medium."""
    if score >= HIGH_THRESHOLD:
        return "high"
    if score >= MEDIUM_THRESHOLD or both_matched:
        return "medium"
    return "low"


def _tcv_alias_slug(to: str) -> str:
    """Extract the bare `<slug>` from a `+tcv_<slug>@...` recipient in `To`, or ''."""
    if not to:
        return ""
    for _name, addr in getaddresses([to]):
        local, _, _domain = addr.strip().lower().partition("@")
        if "+" not in local:
            continue
        _, _, tag = local.partition("+")
        if tag.startswith(ALIAS_PREFIX):
            slug = tag[len(ALIAS_PREFIX) :].strip("_")
            if slug:
                return slug
    return ""


def _score_alias(app, alias_slug: str) -> tuple[int, list[str]]:
    """Score a `+tcv_<slug>` recipient match against an application's company."""
    if not alias_slug:
        return 0, []
    company = getattr(app, "company", "") or ""
    candidates = {company_slug(company), company_slug(company_identity_key(company))}
    candidates.discard("")
    if alias_slug in candidates:
        return SCORE_TRACKING_ALIAS, [f"tracking alias matched +{ALIAS_PREFIX}{alias_slug}"]
    return 0, []


def _score_app(
    app, domain: str, family: str, text: str, alias_slug: str = ""
) -> tuple[int, MatchResult] | None:
    """Score one application against a message; None when nothing matched."""
    alias_score, alias_evidence = _score_alias(app, alias_slug)
    score, evidence = _score_domain(app, domain, family)
    text_score, text_evidence, hits = _score_text(app, text)
    score += alias_score + text_score
    if score <= 0:
        return None
    label = getattr(app, "company", "") or "Application"
    if getattr(app, "role", ""):
        label = f"{label} — {app.role}"
    confidence = _confidence(score, hits == 2)
    return score, MatchResult(app.id, label, confidence, alias_evidence + evidence + text_evidence)


def match_message(
    applications: list, *, sender: str, subject: str, snippet: str, to: str = ""
) -> MatchResult | None:
    """Best-matching application for a message, or None when none or a tie."""
    domain = sender_domain(sender)
    family = _ats_family(domain)
    text = _normalize(f"{subject} {snippet}")
    alias_slug = _tcv_alias_slug(to)
    results = (_score_app(app, domain, family, text, alias_slug) for app in applications)
    scored = [r for r in results if r is not None]
    if not scored:
        return None
    scored.sort(key=lambda item: item[0], reverse=True)
    if len(scored) > 1 and scored[0][0] == scored[1][0]:
        return None
    return scored[0][1]
