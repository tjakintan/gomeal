"""Feedback on generated recipes. The generation id is stored in frame_id."""
from typing import Any, get_args

from routes.feedback.store import save
from schemas import GenerateFeedbackReason
from services.db import query

VALID_REASONS = set(get_args(GenerateFeedbackReason))


def save_generation_feedback(
    *,
    user_sub: str,
    generation_id: str,
    field: str,                    # a recipe field, or "all"
    rating: int,
    reason: str | None,
    pipeline_version: str,
    trace: dict[str, Any],         # the request, the shared context and the result
) -> int:
    if rating not in (-1, 1):
        raise ValueError("rating must be -1 or 1")
    if rating == 1 or reason not in VALID_REASONS:
        reason = None  # reasons only apply to 👎
    return save(
        kind="generation", user_sub=user_sub, frame_id=generation_id, field=field,
        rating=rating, reason=reason, pipeline_version=pipeline_version, trace=trace)


def get_field_stats(pipeline_version: str | None = None) -> list[dict]:
    """How often each part of a recipe is rated down, worst first."""
    return query(
        """
        SELECT field, COUNT(*) AS n,
               AVG((rating = -1)::int)::float AS down_rate,
               COUNT(DISTINCT user_sub)       AS users
        FROM chefnex_feedback
        WHERE kind = 'generation'
          AND created_at > NOW() - INTERVAL '90 days'
          AND (%s::text IS NULL OR pipeline_version = %s)
        GROUP BY field
        ORDER BY down_rate DESC, n DESC
        """,
        (pipeline_version, pipeline_version)) or []


def get_negative_generations(field: str | None = None, limit: int = 100) -> list[dict]:
    """Recipes that were rated down, with everything needed to reproduce them."""
    return query(
        """
        SELECT id, frame_id AS generation_id, field, reason, trace, pipeline_version
        FROM chefnex_feedback
        WHERE kind = 'generation'
          AND rating = -1
          AND (%s::text IS NULL OR field = %s)
        ORDER BY created_at DESC
        LIMIT %s
        """,
        (field, field, limit)) or []
