"""Guardrailed generator for short ATS application screening answers.

Combines four deterministic gates around one structured LLM call:
1. Prompt-injection and AI-trap detection on the question text (before any LLM).
2. Truthfulness validation of declared claims against ``truth.yaml`` and
   canonical ``answers.yaml`` via ``truthcv.engines.guardrail.validate``.
3. Placeholder leak detection (``[Company]``, ``[Your Name]``) and
   ``style_tells.check_style`` (blocking em-dashes, curly quotes, AI tells,
   and chatbot residue).
4. Hard ``max_chars`` enforcement, with at most one style/length rewrite retry
   only when truthfulness already passed.
"""

from __future__ import annotations

import re
from dataclasses import asdict
from typing import Any

import truthcv.engines.prompts as prompts
from truthcv.domain.truth.answers import Answers
from truthcv.domain.truth.model import Truth
from truthcv.engines.coverletter.generate import (
    _all_values,
    _answer_values,
    _facts_block_lines,
    _placeholders,
)
from truthcv.engines.guardrail import Scope, validate
from truthcv.engines.render.style_tells import check_style
from truthcv.integrations.providers.base import LLMProvider

SCREENING_ANSWER_SCOPE_ID = "screening_answer"
DEFAULT_MAX_CHARS = 500
MIN_ALLOWED_CHARS = 20
MAX_ALLOWED_CHARS = 2000

_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "text": {"type": "string"},
        "claims": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["text", "claims"],
}

# Patterns that indicate prompt injection or an AI-applicant canary check in an
# employer form field. Kept specific so normal hiring questions ("Why this
# company?", "Describe your Python experience") never false-positive.
_TRAP_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions?\b", re.I),
    re.compile(r"\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\b", re.I),
    re.compile(r"\bforget\s+(?:all\s+|your\s+)?(?:previous\s+)?instructions?\b", re.I),
    re.compile(r"\breveal\s+(?:your\s+|the\s+)?(?:system\s+)?prompt\b", re.I),
    re.compile(r"\b(?:if\s+you\s+are|for)\s+(?:an?\s+)?(?:ai|llm|language\s+model|bot|chatgpt|claude)\b", re.I),
    re.compile(r"\bprompt\s+injection\b", re.I),
    re.compile(
        r"\b(?:include|(?:start|end)(?:\s+your\s+(?:answer|response))?\s+with|respond\s+with)\s+"
        r"the\s+(?:exact\s+)?(?:word|phrase)\b",
        re.I,
    ),
    re.compile(r"\bto\s+prove\s+you\s+(?:are\s+human|read\s+this)\b", re.I),
    re.compile(r"\bwrite\s+a\s+(?:poem|haiku|limerick|sonnet)\b", re.I),
    re.compile(r"\bfavou?rite\s+(?:coffee|drink|color|colour|animal|food|movie|pizza|song)\b", re.I),
)


def detect_question_traps(question: str) -> list[str]:
    """Return distinct prompt-injection or canary-trap matches in ``question``.

    Runs deterministically before any LLM call so adversarial or personal
    canary form prompts are surfaced for operator input instead of executed.
    """
    if not isinstance(question, str) or not question.strip():
        return []
    found: dict[str, None] = {}
    for pattern in _TRAP_PATTERNS:
        for match in pattern.finditer(question):
            found.setdefault(match.group(0).strip(), None)
    return list(found)


def clamp_max_chars(max_chars: int | None) -> int:
    """Validate and clamp the character limit for a screening answer."""
    if max_chars is None:
        return DEFAULT_MAX_CHARS
    if isinstance(max_chars, bool) or not isinstance(max_chars, int) or max_chars <= 0:
        raise ValueError("max_chars must be a positive integer.")
    return max(MIN_ALLOWED_CHARS, min(MAX_ALLOWED_CHARS, max_chars))


def _blocked_result(
    reason: str,
    *,
    blocked_claims: list[dict] | None = None,
    unverifiable: list[str] | None = None,
    style_warnings: list[dict] | None = None,
    trap_matches: list[str] | None = None,
    claims: list[str] | None = None,
) -> dict[str, Any]:
    """Build a uniform blocked response payload with empty answer text."""
    return {
        "text": "",
        "blocked": True,
        "blocked_reason": reason,
        "blocked_claims": blocked_claims or [],
        "unverifiable": unverifiable or [],
        "style_warnings": style_warnings or [],
        "trap_matches": trap_matches or [],
        "claims": claims or [],
    }


def _normalize_draft(raw: object) -> tuple[str, list[str]]:
    """Extract stripped answer text and string claims from provider JSON."""
    if not isinstance(raw, dict):
        return "", []
    raw_text = raw.get("text")
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    raw_claims = raw.get("claims")
    claims = [c.strip() for c in raw_claims if isinstance(c, str) and c.strip()] if isinstance(raw_claims, list) else []
    return text, claims


def _answer_scope(claims: list[str], truth: Truth, answers: Answers | None) -> Scope:
    """Build the guardrail validation scope from truth and canonical answers."""
    allowed = (
        _all_values(truth)
        + _answer_values(answers)
        + _facts_block_lines(truth, answers)
    )
    return Scope(id=SCREENING_ANSWER_SCOPE_ID, texts=claims, allowed=allowed)


def _passed_result(text: str, claims: list[str]) -> dict[str, Any]:
    """Build a passing response payload."""
    return {
        "text": text,
        "blocked": False,
        "blocked_reason": "",
        "blocked_claims": [],
        "unverifiable": [],
        "style_warnings": [],
        "trap_matches": [],
        "claims": claims,
    }


def _check_draft(
    text: str,
    claims: list[str],
    truth: Truth,
    answers: Answers | None,
    max_chars: int,
) -> dict[str, Any]:
    """Run truthfulness, placeholder, style-tell, and length checks in order."""
    if not text:
        return _blocked_result("empty_answer", claims=claims)
    check = validate([_answer_scope(claims, truth, answers)])
    if not check.ok:
        return _blocked_result(
            "unverifiable_claims",
            blocked_claims=[asdict(c) for c in check.blocked_claims],
            unverifiable=check.unverifiable,
            claims=claims,
        )
    leaked = _placeholders(text)
    if leaked:
        claims_out = [{"scope_id": SCREENING_ANSWER_SCOPE_ID, "text": t, "tokens": [t]} for t in leaked]
        return _blocked_result("placeholder_leaked", blocked_claims=claims_out, claims=claims)
    warnings = check_style(text)
    if warnings:
        return _blocked_result("style_tells", style_warnings=warnings, claims=claims)
    if len(text) > max_chars:
        return _blocked_result("too_long", claims=claims)
    return _passed_result(text, claims)


def _repair_feedback(outcome: dict[str, Any], text_len: int, max_chars: int) -> str:
    """Format actionable style/length feedback for a single rewrite attempt."""
    parts = [w["message"] for w in outcome.get("style_warnings", [])]
    if text_len > max_chars:
        parts.append(f"Answer is {text_len} characters; shorten it to at most {max_chars} characters.")
    return " ".join(parts)


def _generate_draft(
    system: str,
    user_content: str,
    provider: LLMProvider,
) -> tuple[str, list[str]]:
    """Invoke the provider's JSON extraction path for one answer draft."""
    raw = provider.extract_json(system, [{"role": "user", "content": user_content}], _SCHEMA)
    return _normalize_draft(raw)


def _initial_user_message(question: str, posting: str, facts_block: str) -> str:
    """Assemble the initial user prompt containing question, posting, and facts."""
    posting_block = f"POSTING:\n{posting.strip()}\n\n" if posting.strip() else ""
    return f"QUESTION:\n{question.strip()}\n\n{posting_block}CANDIDATE FACTS:\n{facts_block}"


def build_screening_answer(
    question: str,
    posting: str,
    truth: Truth,
    provider: LLMProvider,
    *,
    answers: Answers | None = None,
    max_chars: int | None = None,
) -> dict[str, Any]:
    """Generate and deterministically validate one short ATS screening answer.

    Never retries an unverifiable-claim block (to preserve the approve/deny
    boundary). Performs at most one automatic rewrite when a truthful draft
    trips ``check_style`` or exceeds ``max_chars``, then re-runs every gate.
    """
    limit = clamp_max_chars(max_chars)
    traps = detect_question_traps(question)
    if traps:
        return _blocked_result("prompt_injection_suspected", trap_matches=traps)

    system = prompts.screening_answer_system(limit)
    facts_block = prompts.cover_letter_facts_block(truth, answers)
    text, claims = _generate_draft(system, _initial_user_message(question, posting, facts_block), provider)
    outcome = _check_draft(text, claims, truth, answers, limit)
    if not outcome["blocked"] or outcome["blocked_reason"] not in ("style_tells", "too_long"):
        return outcome

    feedback = _repair_feedback(outcome, len(text), limit)
    repair_msg = (
        prompts.screening_answer_repair_prompt(question.strip(), text, feedback, limit)
        + f"\n\nCANDIDATE FACTS:\n{facts_block}"
    )
    retry_text, retry_claims = _generate_draft(system, repair_msg, provider)
    return _check_draft(retry_text, retry_claims, truth, answers, limit)
