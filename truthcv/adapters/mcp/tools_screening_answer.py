"""Short ATS screening-question answer tool for the agent MCP surface.

Thin adapter over ``truthcv.services.screening_answers``: no global draft state,
no claim-approval parameter, and ``provider`` stays an internal DI hook hidden
from the advertised JSON Schema by ``truthcv.infra.mcpschema``.
"""

from __future__ import annotations

from truthcv.integrations.providers import get_provider
from truthcv.services.screening_answers import (
    answer_screening_question as _answer_screening_question,
)


def answer_screening_question(
    question: str,
    posting: str = "",
    company: str | None = None,
    max_chars: int | None = None,
    provider=None,
) -> dict:
    """Answer one short open-ended ATS application question from verified facts.

    Grounded strictly in the truth store and canonical answers, gated by the
    truthfulness guardrail and ``style_tells.check_style()`` (blocking em-dashes
    and AI writing tells), and checked for prompt-injection or canary traps
    before calling any model. Pass ``company`` so blocklisted employers are
    refused before generation, and pass ``max_chars`` when the form enforces a
    character limit.
    """
    return _answer_screening_question(
        question,
        posting,
        company=company,
        max_chars=max_chars,
        provider=provider,
        provider_factory=get_provider,
    )
