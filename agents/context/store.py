"""Base for the classes that hold an agent's SQL."""
from __future__ import annotations

# A post anyone may see: the same rule as the backend's feed. Needs `p` and %(sub)s.
VISIBLE_POST = """
    p.status = 'active' AND p.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM users author
                WHERE author.sub = p.user_sub AND author.status = 'active')
    AND (SELECT m.status FROM content_moderation m
         WHERE m.content_type = 'recipe' AND m.post_id = p.id
         ORDER BY m.moderation_version DESC LIMIT 1) = 'approved'
    AND NOT EXISTS (SELECT 1 FROM user_blocks b
                    WHERE (b.blocker_sub = %(sub)s AND b.blocked_sub = p.user_sub)
                       OR (b.blocker_sub = p.user_sub AND b.blocked_sub = %(sub)s))"""


class Store:
    """query is services.db.query: (sql, params) -> list of dict rows."""

    def __init__(self, query) -> None:
        self.query = query

    def _run(self, sql, params=()) -> list[dict]:
        return [dict(row) for row in self.query(sql, params) or []]
