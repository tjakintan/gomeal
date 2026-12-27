"""Writes to chefnex_feedback, which holds both kinds of feedback."""
from typing import Any

from psycopg2.extras import Json

from services.db import query

COLUMNS = ("user_sub", "frame_id", "item_id", "kind", "field", "rating", "reason", "label",
           "ingredient_id", "match_confidence", "box_score", "pipeline_version", "image_key",
           "trace")


def save(**values: Any) -> int:
    """Insert a vote, or change the one this user already gave. Returns the row id."""
    unknown = values.keys() - set(COLUMNS)
    if unknown:
        raise TypeError(f"unknown columns: {unknown}")
    if values.get("trace") is not None:
        values["trace"] = Json(values["trace"])
    # Votes with and without an item have their own unique index.
    target = ("(user_sub, frame_id, item_id)" if values.get("item_id") is not None
              else "(user_sub, frame_id, field) WHERE item_id IS NULL")
    rows = query(
        f"""
        INSERT INTO chefnex_feedback ({", ".join(COLUMNS)})
        VALUES ({", ".join(["%s"] * len(COLUMNS))})
        ON CONFLICT {target}
        DO UPDATE SET rating     = EXCLUDED.rating,
                      reason     = EXCLUDED.reason,
                      image_key  = COALESCE(EXCLUDED.image_key, chefnex_feedback.image_key),
                      created_at = CURRENT_TIMESTAMP
        RETURNING id
        """,
        tuple(values.get(column) for column in COLUMNS))
    return rows[0]["id"]
