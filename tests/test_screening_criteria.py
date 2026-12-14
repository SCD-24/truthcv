"""truthcv.domain.screening.criteria: normalization and profile/posting compatibility checks."""

from __future__ import annotations

import pytest

from truthcv.domain.agentconfig.store import JobProfile
from truthcv.domain.agentconfig.workmode import LocationRule, SharedCriteria
from truthcv.domain.screening.criteria import (
    EOR_STATED_VALUES,
    LOCATION_CRITERION,
    LOCATION_UNSTATED_CRITERION,
    REMOTE_ARRANGEMENT_VALUES,
    REMOTE_MODEL_CRITERION,
    check_location_rules,
    country_compatible,
    eor_compatible,
    evaluate_hard_requirements,
    holds_for_review,
    language_compatible,
    role_type_compatible,
    salary_compatible,
    validate_eor_stated,
    validate_language_requirement,
    validate_remote_arrangement,
    validate_stated_text,
)


class TestValidateRemoteArrangement:
    @pytest.mark.parametrize("value", REMOTE_ARRANGEMENT_VALUES)
    def test_accepts_every_known_value(self, value):
        assert validate_remote_arrangement(value) == value

    @pytest.mark.parametrize(
        "alias", ["onsite", "on-site", "office", "ONSITE", " On-Site ", "OFFICE"]
    )
    def test_on_site_aliases_normalize(self, alias):
        assert validate_remote_arrangement(alias) == "on_site"

    @pytest.mark.parametrize("value", [" Remote ", "REMOTE", "Hybrid", "UNSTATED"])
    def test_case_and_whitespace_insensitive(self, value):
        assert validate_remote_arrangement(value) == value.strip().casefold()

    def test_unknown_value_is_rejected(self):
        with pytest.raises(ValueError, match="Unknown remote arrangement"):
            validate_remote_arrangement("moon-base")

    def test_error_names_allowed_values(self):
        with pytest.raises(ValueError, match="remote, hybrid, on_site, unstated"):
            validate_remote_arrangement("nope")


class TestValidateLanguageRequirement:
    @pytest.mark.parametrize("value", ["", "none", "None", "NONE", "  "])
    def test_no_requirement_normalizes_to_empty(self, value):
        assert validate_language_requirement(value) == ""

    @pytest.mark.parametrize(
        "value", ["unstated", "UNSTATED", "not stated", "Not Stated", "n/a", "N/A", "any", "Any"]
    )
    def test_agent_no_language_synonyms_normalize_to_empty(self, value):
        # An agent that mirrors the remote-arrangement vocabulary ("unstated")
        # onto language must not thereby manufacture a language requirement
        # that causes a false auto-rejection.
        assert validate_language_requirement(value) == ""

    def test_normalizes_case_and_whitespace(self):
        assert validate_language_requirement("  German  ") == "german"

    def test_collapses_internal_whitespace(self):
        assert validate_language_requirement("Swiss   German") == "swiss german"

    def test_non_string_yields_empty(self):
        assert validate_language_requirement(None) == ""


GERMANY_REMOTE = LocationRule(areas=["Germany"], work_modes=["remote"])
KARLSRUHE_ANY = LocationRule(
    areas=["Karlsruhe"], work_modes=["remote", "hybrid", "on_site"]
)
ANYWHERE_HYBRID = LocationRule(areas=[], work_modes=["hybrid"])


class TestCheckLocationRules:
    """One test per row of the location-rule decision table."""

    @pytest.mark.parametrize("arrangement", REMOTE_ARRANGEMENT_VALUES)
    def test_no_rules_passes(self, arrangement):
        assert check_location_rules([], arrangement, "") == ""

    @pytest.mark.parametrize("arrangement", ["", "unstated"])
    def test_unstated_arrangement_passes(self, arrangement):
        assert check_location_rules([GERMANY_REMOTE], arrangement, "") == ""

    @pytest.mark.parametrize("arrangement", ["", "unstated"])
    def test_unstated_arrangement_with_location_judged_as_on_site(self, arrangement):
        rules = [GERMANY_REMOTE, KARLSRUHE_ANY]
        assert check_location_rules(rules, arrangement, "Berlin") == LOCATION_CRITERION
        assert check_location_rules(rules, arrangement, "Karlsruhe") == ""
        remote_only = [GERMANY_REMOTE]
        assert check_location_rules(remote_only, arrangement, "Berlin") == REMOTE_MODEL_CRITERION

    def test_remote_allowed_passes_without_area_check(self):
        assert check_location_rules([GERMANY_REMOTE], "remote", "Paris") == ""

    def test_remote_not_allowed_rejects_remote_model(self):
        rules = [LocationRule(areas=["Karlsruhe"], work_modes=["on_site"])]
        assert check_location_rules(rules, "remote", "") == REMOTE_MODEL_CRITERION

    @pytest.mark.parametrize("arrangement", ["hybrid", "on_site"])
    def test_mode_no_rule_allows_rejects_remote_model(self, arrangement):
        result = check_location_rules([GERMANY_REMOTE], arrangement, "Berlin")
        assert result == REMOTE_MODEL_CRITERION

    def test_hybrid_with_empty_area_rule_passes(self):
        rules = [GERMANY_REMOTE, ANYWHERE_HYBRID]
        assert check_location_rules(rules, "hybrid", "") == ""

    @pytest.mark.parametrize("stated", ["", "unstated", "  "])
    def test_hybrid_without_stated_location_is_held(self, stated):
        result = check_location_rules([GERMANY_REMOTE, KARLSRUHE_ANY], "hybrid", stated)
        assert result == LOCATION_UNSTATED_CRITERION
        assert holds_for_review("rejected", result, "hybrid") is True

    def test_hybrid_in_listed_area_passes_case_insensitively(self):
        rules = [GERMANY_REMOTE, KARLSRUHE_ANY]
        stated = "karlsruhe, baden-württemberg"
        assert check_location_rules(rules, "hybrid", stated) == ""
        assert check_location_rules(rules, "on_site", "KARLSRUHE") == ""

    def test_hybrid_elsewhere_rejects_location(self):
        rules = [GERMANY_REMOTE, KARLSRUHE_ANY]
        assert check_location_rules(rules, "hybrid", "Munich") == LOCATION_CRITERION

    def test_area_from_rule_not_allowing_mode_does_not_match(self):
        # Germany allows only remote, so a hybrid role in Germany outside
        # Karlsruhe is still out of area.
        rules = [GERMANY_REMOTE, KARLSRUHE_ANY]
        assert check_location_rules(rules, "hybrid", "Berlin, Germany") == LOCATION_CRITERION


class TestLanguageCompatible:
    def test_unset_working_language_accepts_anything(self):
        assert language_compatible(None, "german") is True
        assert language_compatible("", "german") is True

    def test_no_requirement_is_always_compatible(self):
        assert language_compatible("german", "") is True

    def test_matching_language_is_compatible(self):
        assert language_compatible("German", "german") is True

    def test_matching_ignores_case_and_whitespace(self):
        assert language_compatible("  GERMAN ", "german") is True

    def test_different_language_is_incompatible(self):
        assert language_compatible("english", "german") is False

    def test_no_fuzzy_matching(self):
        assert language_compatible("german", "deutsch") is False

    @pytest.mark.parametrize(
        "working_language", ["English or German", "English/German", "English, German"]
    )
    def test_multi_valued_profile_matches_any_listed_language(self, working_language):
        assert language_compatible(working_language, "german") is True
        assert language_compatible(working_language, "english") is True

    def test_multi_valued_profile_rejects_unlisted_language(self):
        assert language_compatible("English or German", "french") is False

    @pytest.mark.parametrize(
        ("working_language", "requirement", "expected"),
        [
            ("English", "", True),
            ("English", "english", True),
            ("English", "English (fluent)", True),
            ("English", "english c1", True),
            ("English", "fluent English", True),
            ("English", "German", False),
            ("English", "German (C1)", False),
            ("English", "german and english", False),
            ("English", "English, German (B2)", False),
            ("English", "deutsch", False),
            ("English, German", "german c1", True),
            ("English, German", "german and english", True),
            ("English, German", "french", False),
            ("English", "English; German", False),
            ("English", "English & German", False),
            ("English", "English + German", False),
            ("English", "English (fluent, C1)", True),
            ("English", "very good English skills", True),
            ("English", "n/a", True),
            ("English", "(German)", False),
            ("English", "English (and German)", False),
            ("English", "fluent", False),
        ],
    )
    def test_every_required_language_must_be_a_working_language(
        self, working_language, requirement, expected
    ):
        assert language_compatible(working_language, requirement) is expected

    def test_agent_no_language_synonym_is_always_compatible(self):
        # "unstated" mirrors the remote-arrangement vocabulary; it must
        # normalize to "no requirement" rather than being compared literally.
        assert language_compatible("german", "unstated") is True
        assert language_compatible("german", "any") is True


class TestValidateEorStated:
    @pytest.mark.parametrize("value", EOR_STATED_VALUES)
    def test_accepts_every_known_value(self, value):
        assert validate_eor_stated(value) == value

    def test_normalizes_case_and_whitespace(self):
        assert validate_eor_stated(" Yes ") == "yes"

    def test_unknown_value_is_rejected(self):
        with pytest.raises(ValueError, match="Unknown EOR-stated value"):
            validate_eor_stated("maybe")

    def test_non_string_yields_empty(self):
        assert validate_eor_stated(None) == ""


class TestValidateStatedText:
    def test_collapses_whitespace_and_casefolds(self):
        assert validate_stated_text("  Berlin,   Germany ") == "berlin, germany"

    @pytest.mark.parametrize(
        "value", ["", "unstated", "Not Stated", "n/a", "N/A", "any", "none"]
    )
    def test_no_value_family_normalizes_to_empty(self, value):
        assert validate_stated_text(value) == ""

    def test_non_string_yields_empty(self):
        assert validate_stated_text(None) == ""


class TestSalaryCompatible:
    def test_plain_number_at_or_above_floor(self):
        assert salary_compatible(80000, "90000") is True

    def test_plain_number_below_floor(self):
        assert salary_compatible(80000, "70000") is False

    def test_k_suffix_is_scaled(self):
        assert salary_compatible(100000, "80k") is False
        assert salary_compatible(70000, "80k") is True

    def test_comma_grouped_thousands(self):
        assert salary_compatible(80000, "80,000") is True
        assert salary_compatible(90000, "80,000") is False

    def test_range_compares_its_maximum(self):
        assert salary_compatible(80000, "€70,000–90,000") is True
        assert salary_compatible(95000, "€70,000–90,000") is False

    def test_european_dot_and_space_grouped_thousands(self):
        assert salary_compatible(80000, "€70.000 - €95.000") is True
        assert salary_compatible(100000, "€70.000 - €95.000") is False
        assert salary_compatible(80000, "85 000 EUR") is True
        assert salary_compatible(80000, "85\u00a0000 €") is True
        assert salary_compatible(70000, "70.000,50 EUR") is True
        assert salary_compatible(80000, "80,5k") is True

    def test_unparseable_text_is_compatible(self):
        assert salary_compatible(80000, "competitive") is True

    @pytest.mark.parametrize("stated", ["", "unstated", "n/a"])
    def test_unstated_is_compatible(self, stated):
        assert salary_compatible(80000, stated) is True

    @pytest.mark.parametrize("floor", [None, 0])
    def test_unset_floor_is_compatible(self, floor):
        assert salary_compatible(floor, "1") is True


class TestCountryCompatible:
    def test_exact_match(self):
        assert country_compatible("Germany", "germany") is True

    def test_containment_either_direction(self):
        assert country_compatible("Germany", "Berlin, Germany") is True
        assert country_compatible("Berlin, Germany", "Germany") is True

    def test_mismatch_is_incompatible(self):
        assert country_compatible("Germany", "France") is False

    @pytest.mark.parametrize("stated", ["", "unstated"])
    def test_unstated_is_compatible(self, stated):
        assert country_compatible("Germany", stated) is True

    @pytest.mark.parametrize("country", [None, ""])
    def test_unset_profile_country_is_compatible(self, country):
        assert country_compatible(country, "France") is True


class TestRoleTypeCompatible:
    def test_stated_matching_rejected_entry_is_incompatible(self):
        assert role_type_compatible(["internship"], "Internship") is False

    def test_substring_matches_either_direction(self):
        assert role_type_compatible(["contract"], "6-month contract role") is False
        assert role_type_compatible(["short-term contract"], "contract") is False

    def test_unrelated_type_is_compatible(self):
        assert role_type_compatible(["internship"], "permanent") is True

    @pytest.mark.parametrize("rejected", [None, []])
    def test_no_rejected_types_is_compatible(self, rejected):
        assert role_type_compatible(rejected, "internship") is True

    @pytest.mark.parametrize("stated", ["", "unstated"])
    def test_unstated_is_compatible(self, stated):
        assert role_type_compatible(["internship"], stated) is True


class TestEorCompatible:
    def test_disallowed_and_stated_yes_is_incompatible(self):
        assert eor_compatible(False, "yes") is False

    @pytest.mark.parametrize("stated", ["no", "unstated", ""])
    def test_disallowed_but_not_stated_yes_is_compatible(self, stated):
        assert eor_compatible(False, stated) is True

    @pytest.mark.parametrize("allowed", [True, None])
    def test_allowing_profile_accepts_yes(self, allowed):
        assert eor_compatible(allowed, "yes") is True


def _full_profile(**overrides):
    """A JobProfile with the profile-level hard requirements set; overridable per test."""
    fields = dict(
        name="p",
        enabled=True,
        keywords=["backend"],
        working_language="german",
        salary_floor=100000,
        currency="EUR",
        employment_country="Germany",
        eor_allowed=False,
    )
    fields.update(overrides)
    return JobProfile(**fields)


def _shared(**overrides):
    """SharedCriteria with a Germany-remote rule and "internship" rejected."""
    fields = dict(location_rules=(GERMANY_REMOTE,), rejected_role_types=("internship",))
    fields.update(overrides)
    return SharedCriteria(**fields)


def _check(evidence, profile=None, shared=None):
    """evaluate_hard_requirements with the default full profile and shared criteria."""
    return evaluate_hard_requirements(
        profile or _full_profile(), evidence, shared or _shared()
    )


class TestEvaluateHardRequirements:
    def test_all_unstated_evidence_is_compatible(self):
        assert _check({}) == ("", "")

    def test_fully_compatible_evidence(self):
        evidence = {
            "remote_arrangement": "remote",
            "language_requirement": "german",
            "salary_stated": "120,000",
            "employment_country_stated": "germany",
            "role_type_stated": "permanent",
            "eor_stated": "no",
        }
        assert _check(evidence) == ("", "")

    def test_remote_violation(self):
        criterion, reason = _check({"remote_arrangement": "on_site"})
        assert criterion == "remote_model"
        assert "on_site" in reason

    def test_language_violation(self):
        criterion, _ = _check({"language_requirement": "french"})
        assert criterion == "working_language"

    def test_salary_violation(self):
        criterion, reason = _check({"salary_stated": "80k"})
        assert criterion == "salary_floor"
        assert "80k" in reason

    def test_country_violation(self):
        criterion, _ = _check({"employment_country_stated": "France"})
        assert criterion == "employment_country"

    def test_role_type_violation(self):
        criterion, reason = _check({"role_type_stated": "Internship"})
        assert criterion == "rejected_role_types"
        assert "internship" in reason

    @pytest.mark.parametrize(
        "rejected, listed",
        [(("intern",), "['intern']"), (("intern", "agency"), "['intern', 'agency']")],
    )
    def test_role_type_reason_lists_rejected_types_in_brackets(self, rejected, listed):
        _, reason = _check(
            {"role_type_stated": "intern"}, shared=_shared(rejected_role_types=rejected)
        )
        assert reason == (
            f"Profile rejects role types {listed} but the posting states "
            "role type 'intern'."
        )

    def test_eor_violation(self):
        criterion, reason = _check({"eor_stated": "yes"})
        assert criterion == "eor_allowed"
        assert "EOR" in reason

    def test_eor_evidence_is_normalized(self):
        criterion, _ = _check({"eor_stated": " Yes "})
        assert criterion == "eor_allowed"

    def test_remote_failure_wins_over_salary(self):
        criterion, _ = _check({"remote_arrangement": "on_site", "salary_stated": "50000"})
        assert criterion == "remote_model"

    def test_location_violation(self):
        shared = _shared(location_rules=(GERMANY_REMOTE, KARLSRUHE_ANY))
        evidence = {"remote_arrangement": "hybrid", "location_stated": "Munich"}
        criterion, reason = _check(evidence, shared=shared)
        assert criterion == "location"
        assert "Munich" in reason

    def test_location_in_area_passes(self):
        shared = _shared(location_rules=(GERMANY_REMOTE, KARLSRUHE_ANY))
        evidence = {
            "remote_arrangement": "hybrid",
            "location_stated": "karlsruhe, baden-württemberg",
        }
        assert _check(evidence, shared=shared) == ("", "")

    def test_unstated_location_is_held_not_rejected(self):
        shared = _shared(location_rules=(KARLSRUHE_ANY,))
        criterion, _ = _check({"remote_arrangement": "on_site"}, shared=shared)
        assert criterion == LOCATION_UNSTATED_CRITERION
        assert holds_for_review("rejected", criterion, "on_site") is True

    def test_unstated_location_does_not_bypass_hard_requirements(self):
        shared = _shared(location_rules=(KARLSRUHE_ANY,))
        profile = _full_profile(working_language="English")
        criterion, _ = _check(
            {"remote_arrangement": "hybrid", "language_requirement": "German"},
            profile=profile,
            shared=shared,
        )
        assert criterion == "working_language"
        criterion, _ = _check(
            {"remote_arrangement": "on_site", "salary_stated": "50.000 EUR"},
            profile=profile,
            shared=shared,
        )
        assert criterion == "salary_floor"

    def test_location_failure_wins_over_salary(self):
        shared = _shared(location_rules=(KARLSRUHE_ANY,))
        evidence = {
            "remote_arrangement": "hybrid",
            "location_stated": "Munich",
            "salary_stated": "50000",
        }
        criterion, _ = _check(evidence, shared=shared)
        assert criterion == "location"

    def test_unset_requirements_never_fail(self):
        profile = _full_profile(
            working_language="", salary_floor=None, employment_country="", eor_allowed=None
        )
        evidence = {
            "remote_arrangement": "on_site",
            "language_requirement": "french",
            "salary_stated": "1",
            "employment_country_stated": "France",
            "role_type_stated": "internship",
            "eor_stated": "yes",
        }
        assert _check(evidence, profile, SharedCriteria()) == ("", "")


class TestHoldsForReview:
    @pytest.mark.parametrize("label", ["Remote model", "remote_model", "remote-model"])
    def test_remote_labels_held(self, label):
        assert holds_for_review("rejected", label, "unstated") is True

    @pytest.mark.parametrize("arrangement", ["hybrid", "on_site", "remote", ""])
    def test_stated_arrangement_not_held(self, arrangement):
        assert holds_for_review("rejected", "remote_model", arrangement) is False

    @pytest.mark.parametrize(
        "criterion", ["working_language", "salary_floor", "location", ""]
    )
    def test_other_criteria_not_held(self, criterion):
        assert holds_for_review("rejected", criterion, "unstated") is False

    def test_unstated_arrangement_with_location_not_held(self):
        assert holds_for_review("rejected", "remote_model", "unstated", "Berlin") is False
        assert holds_for_review("rejected", "remote_model", "unstated", "unstated") is True

    @pytest.mark.parametrize("verdict", ["passed", "deferred", ""])
    def test_non_rejected_not_held(self, verdict):
        assert holds_for_review(verdict, "remote_model", "unstated") is False

    @pytest.mark.parametrize("arrangement", ["hybrid", "on_site"])
    def test_unstated_location_held(self, arrangement):
        assert holds_for_review("rejected", LOCATION_UNSTATED_CRITERION, arrangement) is True

    def test_unstated_location_not_held_unless_rejected(self):
        assert holds_for_review("passed", LOCATION_UNSTATED_CRITERION, "hybrid") is False
