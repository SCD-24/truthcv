import pytest

from truthcv.domain.screening.rejection_categories import (
    REJECTION_CATEGORIES,
    normalize_failing_criterion as norm,
)


@pytest.mark.parametrize("key", REJECTION_CATEGORIES)
def test_canonical_key_unchanged(key):
    assert norm(key) == key


def test_idempotent_over_sample():
    for x in ["1. Fully remote", "Employment country: Germany", "zzz", "", None,
              "Salary floor", "EOR not allowed", "Cooldown active"]:
        assert norm(norm(x)) == norm(x)


@pytest.mark.parametrize("raw,expected", [
    ("Chief Financial Officer role mismatch", "role_fit"),
    ("contract officer", "rejected_role_types"),
    ("office attendance required", "remote_model"),
])
def test_office_whole_word(raw, expected):
    assert norm(raw) == expected


def test_blank():
    assert norm("") == ""
    assert norm("   ") == ""
    assert norm(None) == ""


@pytest.mark.parametrize("raw,expected", [
    ("Employment country: Germany", "employment_country"),
    ("Remote model", "remote_model"),
    ("1. Fully remote", "remote_model"),
    ("entity", "role_fit"),
    ("qwertyuiop", "other"),
    ("corporate", "other"),
    ("theory of people", "other"),
    ("EOR required", "eor_allowed"),
    ("day rate too low", "salary_floor"),
])
def test_examples(raw, expected):
    assert norm(raw) == expected


def test_location_is_its_own_category():
    assert "location" in REJECTION_CATEGORIES
    assert norm("location") == "location"
    assert norm("Location") == "location"


@pytest.mark.parametrize("raw", [
    "Location: Munich", "wrong location", "Employment country: Germany",
    "relocation required",
])
def test_old_free_text_location_mapping_unchanged(raw):
    assert norm(raw) == "employment_country"


def test_company_blocked_is_canonical():
    assert norm("company_blocked") == "company_blocked"


@pytest.mark.parametrize("raw", ["rejected_role_type:consulting", "rejected_role_type:agency", "role_type mismatch"])
def test_underscored_role_type_maps_to_rejected_role_types(raw):
    assert norm(raw) == "rejected_role_types"
