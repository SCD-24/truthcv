"""Canonical work modes, location rules and the criteria shared by every profile.

A location rule names the areas a role may be in and the work modes allowed
there. This module owns the canonical work-mode vocabulary (shared with the
screening criteria), the ``SharedCriteria`` value every profile is screened
against, and the pure conversions between rules and the older flat
``locations`` / ``remote_model`` shape.
"""

from __future__ import annotations

from dataclasses import dataclass, field

REMOTE = "remote"
HYBRID = "hybrid"
ON_SITE = "on_site"

# The canonical work modes, most to least restrictive.
WORK_MODES: tuple[str, ...] = (REMOTE, HYBRID, ON_SITE)

# Aliases job boards and postings commonly use for "on_site", normalised
# before comparison against WORK_MODES.
ON_SITE_ALIASES = frozenset({"onsite", "on-site", "office"})

# Legacy remote_model value -> the work modes it accepted. Anything not a key
# (including None and unrecognised text) accepted every arrangement.
_LEGACY_MODES: dict[str, list[str]] = {
    REMOTE: [REMOTE],
    HYBRID: [REMOTE, HYBRID],
}


def canonical_text(value: object) -> str:
    """Strip, casefold and map the on-site aliases; never raises, "" for non-str.

    An unrecognised value is returned as-is (casefolded) so callers can decide
    what unknown means; ``normalise_work_mode`` is the strict variant.
    """
    cleaned = value.strip().casefold() if isinstance(value, str) else ""
    return ON_SITE if cleaned in ON_SITE_ALIASES else cleaned


def normalise_work_mode(text: object) -> str | None:
    """Return the canonical work mode for ``text``, or None when it is not one."""
    cleaned = canonical_text(text)
    return cleaned if cleaned in WORK_MODES else None


@dataclass
class LocationRule:
    """Areas (empty = anywhere) and the work modes allowed in them."""

    areas: list[str] = field(default_factory=list)
    work_modes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        """Serialize to a dict with snake_case keys."""
        return {"areas": self.areas, "work_modes": self.work_modes}

    @classmethod
    def from_dict(cls, raw: object) -> LocationRule | None:
        """Parse leniently; None when the rule is unusable (not a dict, bad areas, no modes)."""
        if not isinstance(raw, dict):
            return None
        raw_areas = raw.get("areas", [])
        if not isinstance(raw_areas, list):
            return None
        areas = [a.strip() for a in raw_areas if isinstance(a, str) and a.strip()]
        raw_modes = raw.get("work_modes", [])
        modes = {normalise_work_mode(m) for m in raw_modes} if isinstance(raw_modes, list) else set()
        work_modes = [m for m in WORK_MODES if m in modes]
        return cls(areas=areas, work_modes=work_modes) if work_modes else None


@dataclass(frozen=True)
class SharedCriteria:
    """The location rules and role types applied to every profile equally."""

    location_rules: tuple[LocationRule, ...] = ()
    accepted_role_types: tuple[str, ...] = ()
    rejected_role_types: tuple[str, ...] = ()


def parse_rules(raw: list) -> list[LocationRule]:
    """Parse a stored ``location_rules`` list, dropping unusable rules."""
    parsed = (LocationRule.from_dict(item) for item in raw)
    return [rule for rule in parsed if rule is not None]


def legacy_rules(locations: list[str] | None, remote_model: str | None) -> list[LocationRule]:
    """Derive the one rule a legacy flat profile stands for; [] when it had no filter."""
    if not locations and remote_model is None:
        return []
    modes = _LEGACY_MODES.get(canonical_text(remote_model), list(WORK_MODES))
    return [LocationRule(areas=list(locations or []), work_modes=list(modes))]


def legacy_locations(rules: list[LocationRule]) -> list[str]:
    """Ordered, de-duplicated union of every rule's areas."""
    return list(dict.fromkeys(area for rule in rules for area in rule.areas))


def legacy_remote_model(rules: list[LocationRule]) -> str | None:
    """The legacy remote_model equivalent to ``rules``: the most permissive mode any rule allows.

    Inverse of ``legacy_rules`` for a derived rule, so a legacy profile reads
    back the arrangement filter it was stored with. None when there are no rules.
    """
    if not rules:
        return None
    allowed = {mode for rule in rules for mode in rule.work_modes}
    return next(mode for mode in reversed(WORK_MODES) if mode in allowed or mode == REMOTE)
