"""Public facts about users only: never email, birthday or login data."""
from __future__ import annotations

from agents.context.store import Store
from schemas import LeaderboardEntry

# The backend's LEADERBOARD_ORDER in leaderboard.ts. Keep them the same, or ranks will differ.
RANKED = """
WITH ranked AS (
  SELECT row_number() OVER (ORDER BY COALESCE(level, 1) DESC, COALESCE(xp, 0) DESC,
                            COALESCE(bread, 0) DESC, last_action_at ASC, sub ASC)::int AS rank,
         sub, avatar, first_name, last_name, profile_name, COALESCE(xp, 0) AS xp,
         COALESCE(level, 1) AS level, COALESCE(badge, 1) AS badge, COALESCE(bread, 0) AS bread, tag_color,
         count(*) OVER ()::int AS of
  FROM users WHERE status = 'active'
)
SELECT * FROM ranked """


class UserStore(Store):
    def _entries(self, where: str, params: dict) -> list[dict]:
        return [{**LeaderboardEntry.model_validate(r).model_dump(mode="json"), "of": r["of"]}
                for r in self._run(RANKED + where, params)]

    def leaderboard(self, limit: int) -> list[dict]:
        return self._entries("ORDER BY rank LIMIT %(limit)s", {"limit": limit})

    def around(self, sub: str) -> list[dict]:
        """The user, with the person above and the person below."""
        return self._entries(
            "WHERE abs(rank - (SELECT rank FROM ranked WHERE sub = %(sub)s)) <= 1 ORDER BY rank",
            {"sub": sub})

    def find(self, sub: str, name: str, limit: int = 3) -> list[dict]:
        """By profile name, exact matches first. Blocked users, in either direction, are left out."""
        return self._entries(
            """WHERE strpos(lower(profile_name), lower(%(name)s)) > 0
               AND NOT EXISTS (SELECT 1 FROM user_blocks b
                               WHERE (b.blocker_sub = %(sub)s AND b.blocked_sub = ranked.sub)
                                  OR (b.blocker_sub = ranked.sub AND b.blocked_sub = %(sub)s))
               ORDER BY lower(profile_name) <> lower(%(name)s), rank LIMIT %(limit)s""",
            {"sub": sub, "name": name, "limit": limit})
