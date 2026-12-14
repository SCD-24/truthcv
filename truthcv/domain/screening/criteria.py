"""Validation and matching for a posting's stated criteria against a profile.

A screening records not just a verdict but the evidence behind it: what the
posting itself said about remote work and required languages, so a rejection
can be explained in terms the operator can check against the posting later.
This module is standalone, like ``truthcv.domain.screening.posting`` and ``truthcv.domain.screening.role``,
and is deliberately not imported by ``truthcv.domain.screening.model`` — the dataclass stays
a plain data shape; only ``truthcv.domain.screening.store`` normalises against it.
"""

from __future__ import annotations

import re

from truthcv.domain.agentconfig.workmode import (
    ON_SITE,
    REMOTE,
    WORK_MODES,
    LocationRule,
    SharedCriteria,
    canonical_text,
)

# The posting's own stated remote arrangement. "" means the field was not
# supplied at all; "unstated" means the agent read the posting and it simply
# did not say — the two are kept distinct because a caller may care which.
REMOTE_ARRANGEMENT_VALUES = ("", *WORK_MODES, "unstated")

# Free-text language requirement values that mean "no requirement stated".
_NO_LANGUAGE_VALUES = frozenset(
    {"", "none", "unstated", "not stated", "n/a", "any"}
)

# Failing criteria the location-rule check can report. REMOTE_MODEL_CRITERION:
# no rule allows the posting's work mode. LOCATION_CRITERION: the posting is
# outside every area allowing its mode. LOCATION_UNSTATED_CRITERION: a
# hybrid/on-site posting states no location, so ``holds_for_review`` routes
# it to the operator instead of rejecting it.
REMOTE_MODEL_CRITERION = "remote_model"
LOCATION_CRITERION = "location"
LOCATION_UNSTATED_CRITERION = "location_unstated"

# The posting's own stated EOR/PEO requirement. "" means not supplied;
# "unstated" means the agent looked and the posting did not say.
EOR_STATED_VALUES = ("", "yes", "no", "unstated")

# Free-text evidence values (salary/employment-country/role-type) that mean
# "no evidence stated" — the general-purpose analogue of _NO_LANGUAGE_VALUES.
_NO_VALUE_STATED = frozenset(
    {"", "none", "unstated", "not stated", "n/a", "any"}
)

# Multiplier applied to a "k" suffix in free-text salary evidence ("80k").
SALARY_KILO_MULTIPLIER = 1000

# Matches a number in free-text salary evidence: comma-grouped ("80,000"),
# dot-grouped ("70.000" / "70.000,50"), or space/NBSP-grouped ("85 000")
# thousands, or a plain number ("80", "80.5", "80,5"), optionally followed
# by a "k" suffix ("80k", "80.5k").
_SALARY_NUMBER_RE = re.compile(
    r"(?:"
    r"(?P<comma>\d{1,3}(?:,\d{3})+(?!\d)(?:\.\d+)?)"
    r"|(?P<dot>\d{1,3}(?:\.\d{3})+(?!\d)(?:,\d+)?)"
    r"|(?P<space>\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?!\d)(?:[.,]\d+)?)"
    r"|(?P<plain>\d+(?:[.,]\d+)?)"
    r")\s*(?P<kilo>k)?",
    re.IGNORECASE,
)


def validate_remote_arrangement(value: str) -> str:
    """Return the normalized remote arrangement, or raise ``ValueError``.

    Normalisation strips whitespace and casefolds, then maps the common
    aliases "onsite"/"on-site"/"office" to "on_site". The result must be one
    of ``REMOTE_ARRANGEMENT_VALUES``.
    """
    cleaned = canonical_text(value)
    if cleaned not in REMOTE_ARRANGEMENT_VALUES:
        raise ValueError(
            f"Unknown remote arrangement {value!r}. Use one of: "
            f"{', '.join(REMOTE_ARRANGEMENT_VALUES)}."
        )
    return cleaned


def validate_language_requirement(value: str) -> str:
    """Return the normalized language requirement, or "" if none is stated.

    Normalisation collapses whitespace and lowercases; "" and "none" (either
    case) both normalise to "" — the posting stated no required language.
    Never raises: any free-text value is accepted as-is once normalised.
    """
    cleaned = " ".join(value.split()).casefold() if isinstance(value, str) else ""
    if cleaned in _NO_LANGUAGE_VALUES:
        return ""
    return cleaned


def _normalise_area(area: str) -> str:
    """Collapse whitespace and casefold an area name for substring matching."""
    return " ".join(area.split()).casefold()


def _in_area(rules: list[LocationRule], location_stated: str) -> bool:
    """Whether some area of ``rules``, casefolded, is a substring of the location."""
    areas = (_normalise_area(area) for rule in rules for area in rule.areas)
    return any(area and area in location_stated for area in areas)


def check_location_rules(
    rules: list[LocationRule], arrangement: str, location_stated: str
) -> str:
    """Check a posting's work mode and stated location against the shared location rules.

    Returns "" when compatible, else the failing criterion. No rules passes. An
    arrangement that is ""/"unstated" with no stated location passes (held for
    review elsewhere); with a stated location it is judged as "on_site". A remote posting passes iff a
    rule allows remote; its location text is not checked. A hybrid/on-site
    posting needs a rule allowing that mode (else ``REMOTE_MODEL_CRITERION``);
    one with no areas passes anywhere. Otherwise an unstated location gives
    ``LOCATION_UNSTATED_CRITERION`` (held for review) and a location matching
    no area by casefolded substring gives ``LOCATION_CRITERION``.
    """
    mode = canonical_text(arrangement)
    if mode not in WORK_MODES and validate_stated_text(location_stated):
        mode = ON_SITE
    if not rules or mode not in WORK_MODES:
        return ""
    allowing = [rule for rule in rules if mode in rule.work_modes]
    if not allowing:
        return REMOTE_MODEL_CRITERION
    if mode == REMOTE or any(not rule.areas for rule in allowing):
        return ""
    stated = validate_stated_text(location_stated)
    if not stated:
        return LOCATION_UNSTATED_CRITERION
    return "" if _in_area(allowing, stated) else LOCATION_CRITERION


def _describe_rules(rules: list[LocationRule]) -> str:
    """One-line human summary of location rules, e.g. "hybrid in Karlsruhe"."""
    return "; ".join(
        f"{', '.join(rule.work_modes)} in {', '.join(rule.areas) or 'anywhere'}"
        for rule in rules
    )


def _location_reason(
    criterion: str, rules: list[LocationRule], arrangement: str, location_stated: str
) -> str:
    """The human-readable reason for a ``check_location_rules`` failure."""
    allowed = _describe_rules(rules)
    if criterion == REMOTE_MODEL_CRITERION:
        return (
            f"Profile location rules allow {allowed} but the posting states "
            f"remote arrangement {arrangement!r}."
        )
    if criterion == LOCATION_UNSTATED_CRITERION:
        return (
            f"Profile location rules allow {allowed} but the {arrangement} "
            "posting states no location."
        )
    return (
        f"Profile location rules allow {allowed} but the {arrangement} posting "
        f"states location {location_stated!r}."
    )


def location_failure(
    rules: list[LocationRule], arrangement: str, location_stated: str
) -> tuple[str, str]:
    """``check_location_rules`` as a ``(failing_criterion, reason)`` pair; ("", "") passes."""
    criterion = check_location_rules(rules, arrangement, location_stated)
    if not criterion:
        return ("", "")
    return (criterion, _location_reason(criterion, rules, arrangement, location_stated))


# Splits a free-text language value into its individual languages: commas,
# slashes, semicolons, ampersands, plus signs, and the words "or"/"and" all
# separate languages ("English or German", "English/German", "English, German").
_LANGUAGE_SPLIT_RE = re.compile(r"[,/;&+]|\bor\b|\band\b", flags=re.IGNORECASE)

# Level words dropped from a posting's language requirement, alongside
# parenthesised text and CEFR levels (a1..c2): "fluent English" and "English
# (C1)" both require English.
_LANGUAGE_QUALIFIERS = (
    "fluent", "native", "business", "professional", "proficient", "proficiency",
    "advanced", "basic", "good", "very good", "working", "written", "spoken",
    "verbal", "skills", "level", "required", "mandatory", "minimum", "language",
)
_PARENTHESES_RE = re.compile(r"[()]")
_QUALIFIER_RE = re.compile(
    r"\b(?:"
    + "|".join(re.escape(word) for word in sorted(_LANGUAGE_QUALIFIERS, key=len, reverse=True))
    + r"|[abc][12])\b",
    flags=re.IGNORECASE,
)


def _split_languages(working_language: str) -> list[str]:
    """Split a profile's free-text ``working_language`` into acceptable tokens.

    Each piece is normalised via ``validate_language_requirement``; empty
    pieces (from e.g. a trailing separator) are dropped.
    """
    pieces = _LANGUAGE_SPLIT_RE.split(working_language)
    return [
        normalised
        for piece in pieces
        if (normalised := validate_language_requirement(piece))
    ]


def _required_languages(requirement: str) -> list[str]:
    """The languages a posting's ``requirement`` names, level qualifiers removed."""
    unqualified = _QUALIFIER_RE.sub(" ", _PARENTHESES_RE.sub(" ", requirement))
    return _split_languages(unqualified)


def language_compatible(working_language: str | None, requirement: str) -> bool:
    """Whether a posting's stated language ``requirement`` fits the profile.

    True when the profile has no working language, the posting states no
    requirement, or EVERY language the requirement names is one of the
    profile's working languages (case/whitespace-insensitively, via the same
    normalisation as ``validate_language_requirement``). Both sides are split
    into languages by the same separators ("English or German",
    "English/German", "English, German", "English & German"); the requirement
    side strips parenthesis characters, CEFR levels and the level words in
    ``_LANGUAGE_QUALIFIERS`` ("English (fluent)", "german c1" name English and
    German) without discarding parenthesised language names. No fuzzy
    matching: "German" and "Deutsch" are not considered the same.
    """
    if not working_language:
        return True
    # Normalise BEFORE the emptiness test: "unstated"/"none"/"n/a" are
    # spellings of "the posting states no requirement" and must take the
    # compatible path, not be compared literally against the profile.
    normalised_requirement = validate_language_requirement(requirement)
    if not normalised_requirement:
        return True
    working = _split_languages(working_language)
    required = _required_languages(requirement)
    if not required:
        return False
    return all(language in working for language in required)


def holds_for_review(
    verdict: str,
    failing_criterion: str,
    remote_arrangement: str,
    location: str = "",
) -> bool:
    """Whether a rejection should be held for the operator instead.

    True only when the verdict is 'rejected' and either the failing criterion
    (casefolded, spaces/hyphens -> '_') is ``LOCATION_UNSTATED_CRITERION`` — a
    hybrid/on-site posting that states no location — or the posting's remote
    arrangement (validated/normalised) is 'unstated' and the criterion is
    'remote_model' or contains 'remote'. A rejection resting on evidence the
    posting never stated is not a real contradiction, so the operator decides.
    The unstated-arrangement hold applies only when ``location`` is empty: a
    posting stating a location is judged as on-site, so it is not held.
    """
    if verdict != "rejected":
        return False
    criterion = re.sub(
        r"[\s-]+", "_", (failing_criterion or "").strip().casefold()
    )
    if criterion == LOCATION_UNSTATED_CRITERION:
        return True
    try:
        arrangement = validate_remote_arrangement(remote_arrangement)
    except ValueError:
        return False
    if arrangement != "unstated" or validate_stated_text(location):
        return False
    return criterion == REMOTE_MODEL_CRITERION or "remote" in criterion


def validate_eor_stated(value: str) -> str:
    """Return the normalized EOR-stated value, or raise ``ValueError`` if unknown.

    Mirrors ``validate_remote_arrangement``'s normalisation (strip/casefold).
    "" means the field was not supplied; "unstated" means the agent looked and
    the posting did not say; "yes"/"no" is the posting's own explicit answer
    to whether an EOR/PEO employer of record is required.
    """
    cleaned = value.strip().casefold() if isinstance(value, str) else ""
    if cleaned not in EOR_STATED_VALUES:
        raise ValueError(
            f"Unknown EOR-stated value {value!r}. Use one of: "
            f"{', '.join(EOR_STATED_VALUES)}."
        )
    return cleaned


def validate_stated_text(value: str) -> str:
    """Return normalized free-text stated evidence, or "" if none is stated.

    Used for salary/employment-country/role-type evidence fields: collapses
    whitespace and casefolds, then maps "unstated"-family spellings (the same
    vocabulary as ``_NO_LANGUAGE_VALUES``/``validate_language_requirement``)
    to "". Never raises: free text is accepted as-is once normalised.
    """
    cleaned = " ".join(value.split()).casefold() if isinstance(value, str) else ""
    if cleaned in _NO_VALUE_STATED:
        return ""
    return cleaned


def _parse_max_salary_amount(stated: str) -> float | None:
    """Return the highest numeric amount found in free-text salary evidence.

    Handles plain numbers, English comma-grouped ("80,000"), European
    dot-grouped ("70.000", "70.000,50") and space/NBSP-grouped ("85 000")
    thousands, and a "k" suffix ("80k" -> 80 * ``SALARY_KILO_MULTIPLIER``).
    A range (e.g. "€70,000–90,000" or "€70.000 - €95.000") yields more than
    one candidate number; the maximum is returned, since a posting's range is
    only incompatible with a floor when even its top figure falls short.
    Returns None when no number can be parsed.
    """
    amounts = []
    for match in _SALARY_NUMBER_RE.finditer(stated):
        if match.group("comma"):
            amount = float(match.group("comma").replace(",", ""))
        elif match.group("dot"):
            amount = float(match.group("dot").replace(".", "").replace(",", "."))
        elif match.group("space"):
            cleaned = re.sub(r"[ \u00a0\u202f]", "", match.group("space")).replace(",", ".")
            amount = float(cleaned)
        else:
            amount = float(match.group("plain").replace(",", "."))
        if match.group("kilo"):
            amount *= SALARY_KILO_MULTIPLIER
        amounts.append(amount)
    return max(amounts) if amounts else None


def salary_compatible(salary_floor: int | None, salary_stated: str) -> bool:
    """Whether a posting's stated salary evidence fits a profile's salary_floor.

    Incompatible ONLY when a number can be parsed from ``salary_stated`` and
    its maximum falls below ``salary_floor``. An unset floor, unstated/empty
    evidence, or evidence with no parsable number are all compatible — there
    is nothing to conflict with, or nothing to conflict on.
    """
    if not salary_floor:
        return True
    stated = validate_stated_text(salary_stated)
    if not stated:
        return True
    max_amount = _parse_max_salary_amount(stated)
    if max_amount is None:
        return True
    return max_amount >= salary_floor


def country_compatible(employment_country: str | None, country_stated: str) -> bool:
    """Whether a posting's stated employment country fits the profile's.

    Compares casefolded values, either containing the other (so "Germany"
    matches a stated "Berlin, Germany" and vice versa). An unset profile
    value, or unstated/empty evidence, is always compatible.
    """
    if not employment_country:
        return True
    stated = validate_stated_text(country_stated)
    if not stated:
        return True
    required = employment_country.strip().casefold()
    return required in stated or stated in required


def role_type_compatible(
    rejected_role_types: list[str] | None, role_type_stated: str
) -> bool:
    """Whether a posting's stated role type avoids all of a profile's rejected types.

    Incompatible when the (casefolded) stated role type matches any rejected
    entry as a substring in either direction. No rejected types, or
    unstated/empty evidence, is always compatible.
    """
    if not rejected_role_types:
        return True
    stated = validate_stated_text(role_type_stated)
    if not stated:
        return True
    for rejected in rejected_role_types:
        rejected_norm = rejected.strip().casefold() if isinstance(rejected, str) else ""
        if rejected_norm and (rejected_norm in stated or stated in rejected_norm):
            return False
    return True


def eor_compatible(eor_allowed: bool | None, eor_stated: str) -> bool:
    """Whether a posting's stated EOR evidence fits a profile's eor_allowed.

    Incompatible ONLY when the profile disallows EOR/PEO employment
    (``eor_allowed is False``) and the posting explicitly states one is
    required (``eor_stated == "yes"``). Any other combination — an unset
    profile, an allowing profile, or the posting stating "no"/"unstated"/""
    — is compatible.
    """
    return not (eor_allowed is False and eor_stated == "yes")


def _requirement_checks(profile, evidence: dict, shared: SharedCriteria) -> tuple:
    """The five non-location hard-requirement checks as (criterion, compatible, reason).

    Rejected role types come from ``shared``.
    """
    rejected = shared.rejected_role_types
    language = evidence.get("language_requirement", "")
    salary = evidence.get("salary_stated", "")
    country = evidence.get("employment_country_stated", "")
    role_type = evidence.get("role_type_stated", "")
    # The one evidence value not funnelled through validate_stated_text:
    # normalise casing here so a caller-supplied "Yes" behaves like "yes".
    eor = (evidence.get("eor_stated") or "").strip().casefold()
    return (
        ("working_language", language_compatible(profile.working_language, language),
         f"Profile working language is {profile.working_language!r} but the "
         f"posting explicitly requires {language!r}."),
        ("salary_floor", salary_compatible(profile.salary_floor, salary),
         f"Profile requires a salary floor of {profile.salary_floor!r} but "
         f"the posting states {salary!r}."),
        ("employment_country", country_compatible(profile.employment_country, country),
         f"Profile requires employment country {profile.employment_country!r} "
         f"but the posting states {country!r}."),
        ("rejected_role_types", role_type_compatible(rejected, role_type),
         f"Profile rejects role types {list(rejected)!r} but the "
         f"posting states role type {role_type!r}."),
        ("eor_allowed", eor_compatible(profile.eor_allowed, eor),
         f"Profile requires eor_allowed={profile.eor_allowed!r} but the "
         f"posting states EOR {eor!r}."),
    )


def evaluate_hard_requirements(
    profile, evidence: dict, shared: SharedCriteria
) -> tuple[str, str]:
    """Check a posting's evidence against all of a profile's hard requirements.

    The location rules and rejected role types are read from ``shared``.

    Runs the location rules (work mode and stated location, see
    ``check_location_rules``), then working language, salary_floor,
    employment_country, rejected_role_types, and eor_allowed in that fixed
    order and returns on the first failure as ``(failing_criterion, reason)``;
    ``("", "")`` means the posting is
    compatible with every requirement the profile actually states. ``evidence``
    holds the screening's own evidence fields: remote_arrangement,
    location_stated, language_requirement, salary_stated,
    employment_country_stated, role_type_stated, eor_stated.
    """
    failure = location_failure(
        shared.location_rules,
        evidence.get("remote_arrangement", ""),
        evidence.get("location_stated", ""),
    )
    if failure[0] and failure[0] != LOCATION_UNSTATED_CRITERION:
        return failure
    for criterion, compatible, reason in _requirement_checks(profile, evidence, shared):
        if not compatible:
            return (criterion, reason)
    if failure[0]:
        return failure
    return ("", "")
