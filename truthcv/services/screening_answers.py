"""Service workflow for guardrailed short ATS screening answers.

Kept separate from ``services/letters.py`` so cover-letter PDF rendering and
short ATS textbox answers stay modular. Follows the same caller-supplied
provider contract: adapters pass ``provider_factory=get_provider``; this module
never imports adapters or FastAPI.
"""

from __future__ import annotations

from typing import Any

from truthcv.domain.agentconfig.store import is_blocked, load as load_agent_config
from truthcv.domain.truth.answers import load as load_answers
from truthcv.domain.truth.store import load as load_truth
from truthcv.engines.coverletter.screening_answer import (
    build_screening_answer,
    clamp_max_chars,
    detect_question_traps,
)


def _blocked(reason: str, trap_matches: list[str] | None = None) -> dict[str, Any]:
    """Return a uniform blocked answer payload without touching the LLM."""
    return {
        "text": "",
        "blocked": True,
        "blocked_reason": reason,
        "blocked_claims": [],
        "unverifiable": [],
        "style_warnings": [],
        "trap_matches": trap_matches or [],
        "claims": [],
    }


def answer_screening_question(
    question: str,
    posting: str = "",
    *,
    company: str | None = None,
    max_chars: int | None = None,
    provider=None,
    provider_factory=None,
) -> dict[str, Any]:
    """Generate a guardrailed, style-checked answer to one ATS form question.

    Checks the company blocklist and prompt-injection/canary trap patterns
    BEFORE invoking ``provider_factory``, so refused or adversarial prompts
    never spend an LLM call. Exposes no claim-approval parameter so an
    unattended agent can never self-approve unverifiable facts.
    """
    if not isinstance(question, str) or not question.strip():
        raise ValueError("question is required and must be non-empty.")
    limit = clamp_max_chars(max_chars)
    if company is not None and is_blocked(load_agent_config(), company):
        return _blocked("company_blocked")
    traps = detect_question_traps(question)
    if traps:
        return _blocked("prompt_injection_suspected", trap_matches=traps)
    if provider is None:
        provider = provider_factory("cover_letter")
    return build_screening_answer(
        question,
        posting if isinstance(posting, str) else "",
        load_truth(),
        provider,
        answers=load_answers(),
        max_chars=limit,
    )
