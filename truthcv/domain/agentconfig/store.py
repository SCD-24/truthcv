"""Agent configuration store. Storage: data_dir()/agent_config.json; env fallback remains the agent's default."""

from __future__ import annotations

import json
import zoneinfo
from collections.abc import Iterable
from dataclasses import InitVar, dataclass, field
from pathlib import Path
from typing import TypeVar

import logging

from truthcv.domain.agentconfig.boards import (
    DEFAULT_BOARD_SOURCES,
    catalog_mode,
    is_custom_source,
    posting_url_pattern_error,
    search_url_error,
)
from truthcv.domain.agentconfig.workmode import (
    LocationRule,
    SharedCriteria,
    legacy_locations,
    legacy_remote_model,
    legacy_rules,
    parse_rules,
)
from truthcv.infra.identity.company import company_identity_key
from truthcv.infra.storage import data_dir


# Google dork recency letters, rendered as an after:<date> query operator;
# "none" omits the operator.
DORK_RECENCIES: tuple[str, ...] = ("d", "w", "m", "y", "none")

LOCATION_RULES_KEY = "location_rules"
# The shared role-type lists, stored globally and read from each profile.
ROLE_TYPE_KEYS: tuple[str, ...] = ("accepted_role_types", "rejected_role_types")

_T = TypeVar("_T")


def config_path() -> Path:
    return data_dir() / "agent_config.json"


def _is_string_list(value: object) -> bool:
    """Check if value is a list containing only strings."""
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _ordered_union(groups: Iterable[Iterable[_T]]) -> list[_T]:
    """Every item across ``groups`` once, by equality, in first-seen order."""
    result: list[_T] = []
    for group in groups:
        result.extend(item for item in group if item not in result)
    return result


def _dedupe_boards(boards: list["JobBoard"]) -> list["JobBoard"]:
    """De-duplicate JobBoards by casefolded source, first entry wins, order preserved."""
    seen: set[str] = set()
    result = []
    for board in boards:
        key = board.source.strip().casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(board)
    return result


@dataclass
class JobBoard:
    """One job board the operator has configured beyond the always-searched defaults.

    ``mode`` is only meaningful for a custom (non-catalog) board: "dork"
    searches it via Google, "direct" has the agent search the board's own
    site. A catalog board's effective mode is fixed and computed at resolve
    time (see AgentConfig.resolved_boards()) regardless of what is stored
    here — this field only ever drives behaviour for a custom source.
    """

    source: str = ""
    signin_url: str = ""
    mode: str = ""
    search_url: str = ""
    # Whether this board is actually searched. Missing/non-bool loads as True
    # (mirrors JobProfile.enabled), so a board is only ever excluded by an
    # explicit operator action, never by a hand-edited or older config file.
    enabled: bool = True
    posting_url_pattern: str = ""

    @classmethod
    def from_dict(cls, raw: dict) -> "JobBoard":
        """Construct from a dict, ignoring unknown keys and falling back to defaults on wrong types."""
        kwargs = {}
        if "source" in raw and isinstance(raw["source"], str):
            kwargs["source"] = raw["source"]
        if "signin_url" in raw and isinstance(raw["signin_url"], str):
            kwargs["signin_url"] = raw["signin_url"]
        if "mode" in raw and isinstance(raw["mode"], str):
            kwargs["mode"] = raw["mode"]
        if "search_url" in raw and isinstance(raw["search_url"], str):
            if search_url_error(raw["search_url"]):
                logging.getLogger(__name__).warning(
                    "agent_config.json: stored job board search_url is invalid; dropping it"
                )
            else:
                kwargs["search_url"] = raw["search_url"]
        if "enabled" in raw and isinstance(raw["enabled"], bool):
            kwargs["enabled"] = raw["enabled"]
        if "posting_url_pattern" in raw and isinstance(raw["posting_url_pattern"], str):
            if posting_url_pattern_error(raw["posting_url_pattern"]):
                logging.getLogger(__name__).warning(
                    "agent_config.json: stored job board posting_url_pattern is invalid; dropping it"
                )
            else:
                kwargs["posting_url_pattern"] = raw["posting_url_pattern"]
        return cls(**kwargs)

    def to_dict(self) -> dict:
        """Serialize to a dict with snake_case keys."""
        return {
            "source": self.source,
            "signin_url": self.signin_url,
            "mode": self.mode,
            "search_url": self.search_url,
            "enabled": self.enabled,
            "posting_url_pattern": self.posting_url_pattern,
        }


@dataclass
class JobProfile:
    """Job search profile with search criteria and requirements."""

    name: str = ""
    enabled: bool = True
    # Search group
    keywords: list[str] = field(default_factory=list)
    # Job titles used for Google dork discovery; when empty, dork composition
    # falls back to titles detected from keywords (see truthcv/domain/agentconfig/dorks.py).
    title_keywords: list[str] = field(default_factory=list)
    # Where the role may be and in which work modes; empty = no filter.
    location_rules: list[LocationRule] = field(default_factory=list)
    # Transition shim: the pre-rules flat shape, accepted as constructor
    # kwargs and converted into one rule exactly as load does. Ignored when
    # location_rules is given.
    locations: InitVar[list[str] | None] = None
    # Requirement fields (all optional/nullable per spec)
    remote_model: InitVar[str | None] = None
    employment_country: str | None = None
    eor_allowed: bool | None = None
    require_entity_verification: bool = True
    salary_floor: int | None = None
    salary_ask_min: int | None = None
    salary_ask_max: int | None = None
    currency: str | None = None
    working_language: str | None = None
    glassdoor_min: float | None = None
    glassdoor_min_reviews: int | None = None
    accepted_role_types: list[str] = field(default_factory=list)
    rejected_role_types: list[str] = field(default_factory=list)

    def __post_init__(self, locations: list[str] | None, remote_model: str | None) -> None:
        """Convert the transition-shim legacy kwargs into one rule when no rules were given."""
        self._legacy_remote_model = None
        self._legacy_rules: list[LocationRule] = []
        if not self.location_rules:
            self.location_rules = legacy_rules(locations, remote_model)
            # Kept verbatim so the transition accessor can hand back the
            # operator's original text (e.g. "on-site") while the rules are
            # unchanged; the job feeds still match on that raw spelling.
            self._legacy_remote_model = remote_model
            self._legacy_rules = [LocationRule(r.areas[:], r.work_modes[:]) for r in self.location_rules]

    @classmethod
    def from_dict(cls, raw: dict) -> JobProfile:
        """Construct from a dict, ignoring unknown keys and falling back to defaults on wrong types."""
        kwargs = {}

        # name: str
        if "name" in raw and isinstance(raw["name"], str):
            kwargs["name"] = raw["name"]

        # enabled: bool
        if "enabled" in raw and isinstance(raw["enabled"], bool):
            kwargs["enabled"] = raw["enabled"]

        # keywords, title_keywords: list[str]
        for field_name in ("keywords", "title_keywords"):
            if field_name in raw:
                if _is_string_list(raw[field_name]):
                    kwargs[field_name] = raw[field_name]

        # location_rules wins when present; otherwise the legacy flat
        # locations/remote_model pair is converted into one rule.
        if "location_rules" in raw:
            if isinstance(raw["location_rules"], list):
                kwargs["location_rules"] = parse_rules(raw["location_rules"])
        else:
            if _is_string_list(raw.get("locations")):
                kwargs["locations"] = raw["locations"]
            if isinstance(raw.get("remote_model"), str):
                kwargs["remote_model"] = raw["remote_model"]

        # employment_country, working_language: str | None
        for field_name in ("employment_country", "working_language"):
            if field_name in raw and isinstance(raw[field_name], str):
                kwargs[field_name] = raw[field_name]

        # eor_allowed: bool | None
        if "eor_allowed" in raw and isinstance(raw["eor_allowed"], bool):
            kwargs["eor_allowed"] = raw["eor_allowed"]

        # require_entity_verification: bool
        if "require_entity_verification" in raw and isinstance(raw["require_entity_verification"], bool):
            kwargs["require_entity_verification"] = raw["require_entity_verification"]

        # salary_floor, salary_ask_min, salary_ask_max, glassdoor_min_reviews: int | None
        for field_name in ("salary_floor", "salary_ask_min", "salary_ask_max", "glassdoor_min_reviews"):
            if field_name in raw and isinstance(raw[field_name], int):
                kwargs[field_name] = raw[field_name]

        # glassdoor_min: float | None
        if "glassdoor_min" in raw and isinstance(raw["glassdoor_min"], (int, float)):
            kwargs["glassdoor_min"] = float(raw["glassdoor_min"])

        # currency: str
        if "currency" in raw and isinstance(raw["currency"], str):
            kwargs["currency"] = raw["currency"]

        # accepted_role_types, rejected_role_types: list[str]
        for field_name in ("accepted_role_types", "rejected_role_types"):
            if field_name in raw:
                if _is_string_list(raw[field_name]):
                    kwargs[field_name] = raw[field_name]

        return cls(**kwargs)

    def to_dict(self) -> dict:
        """Serialize to a dict with snake_case keys."""
        return {
            "name": self.name,
            "enabled": self.enabled,
            "keywords": self.keywords,
            "title_keywords": self.title_keywords,
            "location_rules": [r.to_dict() for r in self.location_rules],
            # Derived transition keys, read by an older build rolled back onto
            # the on-disk file and by MCP get_job_profiles; on load
            # `location_rules` wins when both exist.
            "locations": legacy_locations(self.location_rules),
            "remote_model": self._stored_remote_model(),
            "employment_country": self.employment_country,
            "eor_allowed": self.eor_allowed,
            "require_entity_verification": self.require_entity_verification,
            "salary_floor": self.salary_floor,
            "salary_ask_min": self.salary_ask_min,
            "salary_ask_max": self.salary_ask_max,
            "currency": self.currency,
            "working_language": self.working_language,
            "glassdoor_min": self.glassdoor_min,
            "glassdoor_min_reviews": self.glassdoor_min_reviews,
            "accepted_role_types": self.accepted_role_types,
            "rejected_role_types": self.rejected_role_types,
        }

    def _stored_remote_model(self) -> str | None:
        """The legacy remote_model written to disk.

        Returns the originally supplied legacy text while the rules are still the
        ones derived from it; otherwise the value derived from the rules.
        """
        if self._legacy_remote_model is not None and self.location_rules == self._legacy_rules:
            return self._legacy_remote_model
        return legacy_remote_model(self.location_rules)


def _shared_fields(raw: dict, profiles: list[JobProfile]) -> dict:
    """The shared criteria kwargs, each key resolved independently.

    A global key present in ``raw`` wins (a wrong type leaves the default);
    an absent one is derived as the ordered, de-duplicated union over the
    profiles' own values, so a config written before these were global keeps
    every filter it had.
    """
    shared: dict = {}
    if LOCATION_RULES_KEY in raw:
        if isinstance(raw[LOCATION_RULES_KEY], list):
            shared[LOCATION_RULES_KEY] = parse_rules(raw[LOCATION_RULES_KEY])
    else:
        shared[LOCATION_RULES_KEY] = _ordered_union(p.location_rules for p in profiles)
    for key in ROLE_TYPE_KEYS:
        if key not in raw:
            shared[key] = _ordered_union(getattr(p, key) for p in profiles)
        elif _is_string_list(raw[key]):
            shared[key] = raw[key]
    return shared


@dataclass
class AgentConfig:
    """Agent configuration: autonomy mode, blocklist, schedule, and job profiles."""

    MODES = ("off", "semi", "full")

    mode: str = "full"
    blocked_companies: list[str] = field(default_factory=list)
    run_at: list[str] = field(default_factory=lambda: ["09:00", "15:00"])
    run_days: list[str] = field(default_factory=lambda: ["mon", "tue", "wed", "thu", "fri"])
    # Wall-clock IANA timezone that the run_at slots are interpreted in
    # (e.g. "Europe/Berlin"). Defaults to UTC so existing schedules keep
    # firing at exactly the same instant they do today.
    run_timezone: str = "UTC"
    profiles: list[JobProfile] = field(default_factory=list)
    target_companies: list[str] = field(default_factory=list)
    cooldown_days: int | None = None
    # Per-window cooldown overrides. None means "inherit cooldown_days"
    # (which itself falls back to the env var and then 90), so an existing
    # data/agent_config.json behaves exactly as before these existed.
    cooldown_days_same_role: int | None = None
    cooldown_days_same_company: int | None = None
    max_applications_per_run: int | None = None
    # Freshness hard filter: only consider postings published within this many
    # days. It drives ONLY the API-feed filter and the run prompt's hard-filter
    # line; the dork URL's recency is the separate dork_recency setting. None
    # means "unset"; 0 disables the window entirely (any age), mirroring how 0
    # disables a cooldown window.
    max_posting_age_days: int | None = None
    # Google dork recency (after:<date> operator): one of DORK_RECENCIES. Default past week.
    dork_recency: str = "w"
    # The operator's OWN boards, beyond the four defaults. The defaults
    # (truthcv.domain.agentconfig.boards.DEFAULT_BOARD_SOURCES) are unioned in at resolve
    # time via resolved_board_sources(), so they cannot be lost to a bad PUT
    # or a hand-edited file, but a default is now STORED here when it carries
    # a sign-in override OR has been disabled — both are per-board state that
    # would otherwise have nowhere to live.
    job_boards: list[JobBoard] = field(default_factory=list)
    # Where a role may be, and which role types to accept or reject; applied
    # to every profile equally. Empty = no filter.
    location_rules: list[LocationRule] = field(default_factory=list)
    accepted_role_types: list[str] = field(default_factory=list)
    rejected_role_types: list[str] = field(default_factory=list)

    @property
    def shared_criteria(self) -> SharedCriteria:
        """The shared location rules and role types as one immutable value."""
        return SharedCriteria(
            location_rules=tuple(self.location_rules),
            accepted_role_types=tuple(self.accepted_role_types),
            rejected_role_types=tuple(self.rejected_role_types),
        )

    @property
    def enabled(self) -> bool:
        """Whether a scheduled run does anything at all.

        Derived rather than stored: two writers for one piece of state is how
        they diverge. Every existing consumer — agent/agent-config.js, the
        run gate in agent/daily-apply.sh, the Agents page's Run now section —
        reads this and keeps working unchanged.
        """
        return self.mode != "off"

    def resolved_board_sources(self) -> list[str]:
        """ENABLED job board sources actually searched: the four defaults, then the operator's own.

        The one place the union is expressed, so discovery (truthcv/domain/agentconfig/dorks.py)
        and the API cannot drift apart on what "the boards" means. A default or
        custom board the operator has disabled is excluded — see resolved_boards()
        for the full listing (enabled or not).
        """
        return [b.source for b in self.resolved_boards() if b.enabled]

    def resolved_boards(self) -> list[JobBoard]:
        """Job boards actually searched, defaults-first, each carrying its effective mode.

        Mirrors resolved_board_sources()'s defaults-first union but returns
        full JobBoard records (source, signin_url, effective mode) instead of
        bare source strings. Effective mode is the catalog's fixed mode for a
        catalog source (truthcv.domain.agentconfig.boards.catalog_mode), else the board's
        own stored mode, else "dork" — the behaviour every board had before
        modes existed.
        """
        overrides = {b.source.strip().casefold(): b for b in self.job_boards if b.source.strip()}
        result: list[JobBoard] = []
        seen: set[str] = set()
        for source in DEFAULT_BOARD_SOURCES:
            key = source.strip().casefold()
            seen.add(key)
            override = overrides.get(key)
            signin_url = override.signin_url if override else ""
            search_url = override.search_url if override and is_custom_source(source) else ""
            enabled = override.enabled if override else True
            posting_url_pattern = override.posting_url_pattern if override else ""
            result.append(
                JobBoard(
                    source=source,
                    signin_url=signin_url,
                    mode=catalog_mode(source) or "dork",
                    search_url=search_url,
                    enabled=enabled,
                    posting_url_pattern=posting_url_pattern,
                )
            )
            # Catalog boards keep search_url "" — the template applies only to
            # a custom board's own on-site search page.
        for board in self.job_boards:
            key = board.source.strip().casefold()
            if not key or key in seen:
                continue
            seen.add(key)
            mode = catalog_mode(board.source) or (board.mode or "dork")
            search_url = board.search_url if is_custom_source(board.source) else ""
            result.append(
                JobBoard(
                    source=board.source,
                    signin_url=board.signin_url,
                    mode=mode,
                    search_url=search_url,
                    enabled=board.enabled,
                    posting_url_pattern=board.posting_url_pattern,
                )
            )
        return result

    def searched_boards(self) -> list[JobBoard]:
        """Resolved boards actually searched — resolved_boards() filtered to enabled ones.

        A disabled board (default or custom) stays listed by resolved_boards()
        so the operator can re-enable it, but must not contribute a dork,
        direct-board entry, API feed pull, or coverage count — this is the
        one place callers should use instead of resolved_boards() for that.
        """
        return [b for b in self.resolved_boards() if b.enabled]

    @classmethod
    def from_dict(cls, raw: dict) -> AgentConfig:
        """Construct from a dict, ignoring unknown keys and falling back to defaults on wrong types."""
        kwargs = {}

        # mode: str. Migrated from the pre-mode `enabled` boolean when absent,
        # so a config already on the volume keeps the behaviour it has: an
        # enabled agent was a full-auto agent. If a mode key is present—whether
        # valid or stale—it takes precedence and an unrecognised one falls back
        # to the default rather than deferring to enabled, which would silently
        # disable the agent if mode is corrupt and enabled is false.
        if "mode" in raw:
            if raw["mode"] in cls.MODES:
                kwargs["mode"] = raw["mode"]
        elif "enabled" in raw and isinstance(raw["enabled"], bool):
            kwargs["mode"] = "full" if raw["enabled"] else "off"

        # blocked_companies: list[str]
        if "blocked_companies" in raw:
            if _is_string_list(raw["blocked_companies"]):
                kwargs["blocked_companies"] = raw["blocked_companies"]

        # run_at: list[str]
        if "run_at" in raw:
            if _is_string_list(raw["run_at"]):
                kwargs["run_at"] = raw["run_at"]

        # run_days: list[str]
        if "run_days" in raw:
            if _is_string_list(raw["run_days"]):
                kwargs["run_days"] = raw["run_days"]

        # run_timezone: str. Accepted only when it names a real IANA zone;
        # a missing key or a garbage value leaves the dataclass default
        # "UTC" in place rather than raising.
        if "run_timezone" in raw:
            value = raw["run_timezone"]
            if isinstance(value, str) and value:
                try:
                    zoneinfo.ZoneInfo(value)
                except Exception:  # ZoneInfoNotFoundError, ValueError, or anything else
                    pass
                else:
                    kwargs["run_timezone"] = value

        # profiles: list[JobProfile]
        if "profiles" in raw:
            if isinstance(raw["profiles"], list):
                profiles = []
                for item in raw["profiles"]:
                    if isinstance(item, dict):
                        profiles.append(JobProfile.from_dict(item))
                kwargs["profiles"] = profiles

        # job_boards: list[JobBoard]. Each item may be a dict or a bare
        # string (JobBoard(source=item)) so a hand-edited config is
        # forgiving. Blank sources are dropped; duplicates (casefolded
        # source) are dropped, first entry wins.
        if "job_boards" in raw:
            boards: list[JobBoard] = []
            if isinstance(raw["job_boards"], list):
                for item in raw["job_boards"]:
                    if isinstance(item, dict):
                        board = JobBoard.from_dict(item)
                    elif isinstance(item, str):
                        board = JobBoard(source=item)
                    else:
                        continue
                    if not board.source.strip():
                        continue
                    boards.append(board)
            kwargs["job_boards"] = _dedupe_boards(boards)
        else:
            # Migrated from each profile's old preferred_sources when the
            # job_boards key is absent, so an existing config's discovery
            # behaviour survives the upgrade. The defaults are NOT seeded
            # here — they are added at resolve time by resolved_boards() —
            # so an empty result here is correct and simply means "just the
            # defaults, all enabled". (A default is only ever stored once it
            # carries a sign-in override or has been disabled.)
            migrated: list[JobBoard] = []
            raw_profiles = raw.get("profiles")
            if isinstance(raw_profiles, list):
                for item in raw_profiles:
                    if isinstance(item, dict) and _is_string_list(item.get("preferred_sources")):
                        for source in item["preferred_sources"]:
                            # Migrated boards keep today's dork-based discovery
                            # so an existing config's behaviour is unchanged.
                            migrated.append(JobBoard(source=source, mode="dork"))
            kwargs["job_boards"] = _dedupe_boards(migrated)

        # target_companies: list[str]
        if "target_companies" in raw:
            if _is_string_list(raw["target_companies"]):
                kwargs["target_companies"] = raw["target_companies"]

        # cooldown_days: int | None (legacy single window; still the fallback)
        if "cooldown_days" in raw and isinstance(raw["cooldown_days"], int):
            kwargs["cooldown_days"] = raw["cooldown_days"]

        # cooldown_days_same_role / cooldown_days_same_company: int | None
        for field_name in ("cooldown_days_same_role", "cooldown_days_same_company"):
            if field_name in raw:
                # Non-int values fall back to None rather than raising, so a
                # hand-edited config never blocks the run.
                kwargs[field_name] = raw[field_name] if isinstance(raw[field_name], int) else None

        # max_applications_per_run: int | None
        if "max_applications_per_run" in raw and isinstance(raw["max_applications_per_run"], int):
            kwargs["max_applications_per_run"] = raw["max_applications_per_run"]

        # max_posting_age_days: int | None. A value that is not a usable day
        # count falls back to None rather than raising, so a hand-edited config
        # never blocks the run.
        #
        # `isinstance(True, int)` is True in Python, so a bare isinstance check
        # stores the bool: `true` then rendered as a malformed Google recency
        # value that Google ignores — silently widening discovery to all
        # time while the run prompt announced an active filter. Booleans are
        # excluded explicitly, and the API's own bounds are applied here too,
        # since this path reads the file directly and never sees the validator.
        if "max_posting_age_days" in raw:
            value = raw["max_posting_age_days"]
            usable = (
                isinstance(value, int)
                and not isinstance(value, bool)
                and 0 <= value <= 365
            )
            kwargs["max_posting_age_days"] = value if usable else None

        # dork_recency: one of DORK_RECENCIES; anything else (including a legacy
        # "h") keeps the default "w".
        if "dork_recency" in raw and raw["dork_recency"] in DORK_RECENCIES:
            kwargs["dork_recency"] = raw["dork_recency"]

        kwargs.update(_shared_fields(raw, kwargs.get("profiles", [])))

        return cls(**kwargs)

    def to_dict(self) -> dict:
        """Serialize to a dict with snake_case keys."""
        return {
            "mode": self.mode,
            # Derived, not stored — emitted so existing readers of the wire
            # shape (agent-config.js, the Agents page) need no change.
            "enabled": self.enabled,
            "blocked_companies": self.blocked_companies,
            "run_at": self.run_at,
            "run_days": self.run_days,
            "run_timezone": self.run_timezone,
            "profiles": [p.to_dict() for p in self.profiles],
            "job_boards": [b.to_dict() for b in self.job_boards],
            "target_companies": self.target_companies,
            "cooldown_days": self.cooldown_days,
            "cooldown_days_same_role": self.cooldown_days_same_role,
            "cooldown_days_same_company": self.cooldown_days_same_company,
            "max_applications_per_run": self.max_applications_per_run,
            "max_posting_age_days": self.max_posting_age_days,
            "dork_recency": self.dork_recency,
            "location_rules": [r.to_dict() for r in self.location_rules],
            "accepted_role_types": self.accepted_role_types,
            "rejected_role_types": self.rejected_role_types,
        }

    def _stored_profile_copies(self) -> dict:
        """The shared values under the per-profile keys an older build reads."""
        return {
            LOCATION_RULES_KEY: [r.to_dict() for r in self.location_rules],
            "locations": legacy_locations(self.location_rules),
            "remote_model": legacy_remote_model(self.location_rules),
            "accepted_role_types": self.accepted_role_types,
            "rejected_role_types": self.rejected_role_types,
        }

    def _storage_dict(self) -> dict:
        """On-disk shape — distinct from `to_dict()`'s wire shape.

        Here `enabled` means `mode == "full"`, not the wire meaning
        (`mode != "off"`). A pre-mode build only ever reads `enabled`, so this
        is what makes a rollback fail closed: both `semi` and `off` land back
        on a disabled agent, and only `full` survives a rollback still
        running. Storing the wire meaning instead would roll a `semi` config
        back to a fully autonomous one — the opposite of fail-closed.

        For the same reason every stored profile also carries a copy of the
        shared criteria under its old per-profile keys, so an older build
        filters every profile exactly as this one does. The copies are
        storage-only: on load the global keys win.
        """
        d = self.to_dict()
        d["enabled"] = self.mode == "full"
        for profile in d["profiles"]:
            profile.update(self._stored_profile_copies())
        return d


def load() -> AgentConfig:
    """Load the agent config from agent_config.json.

    Returns defaults if file is missing, corrupt, or not a dict.
    """
    p = config_path()
    if not p.exists():
        return AgentConfig()

    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, ValueError):
        return AgentConfig()

    if not isinstance(raw, dict):
        return AgentConfig()

    return AgentConfig.from_dict(raw)


def save(cfg: AgentConfig) -> AgentConfig:
    """Atomically write the agent config to agent_config.json. Returns it."""
    p = config_path()
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(
        json.dumps(cfg._storage_dict(), indent=2),
        encoding="utf-8",
    )
    tmp.replace(p)
    return cfg


def is_blocked(cfg: AgentConfig, company: str) -> bool:
    """Check if a company is blocked.

    Company matching: identity-key equality (truthcv.infra.identity.company.company_identity_key),
    the same key used by truthcv/domain/screening/cooldown.py, so a legal-entity suffix does
    not let a blocked company slip through under a slightly different name
    (blocking "RobCo" also blocks "RobCo GmbH"). Non-string or blank company
    returns False (checked before the key is computed).
    """
    if not isinstance(company, str) or not company.strip():
        return False

    company_key = company_identity_key(company)
    return any(
        company_identity_key(blocked) == company_key
        for blocked in cfg.blocked_companies
    )
