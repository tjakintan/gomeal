from __future__ import annotations

from agents.context.store import Store

# A post that may still count for the streak: the backend's IN_REVIEW in streak.ts.
IN_REVIEW = """pc.credited_at IS NULL
    AND EXISTS (SELECT 1 FROM post p WHERE p.id = pc.post_id AND p.status = 'active')
    AND (SELECT m.status FROM content_moderation m
         WHERE m.content_type = 'recipe' AND m.post_id = pc.post_id
         ORDER BY m.moderation_version DESC LIMIT 1) IS DISTINCT FROM 'rejected'"""


class CreditStore(Store):
    def balance(self, sub: str) -> dict | None:
        rows = self._run(
            """SELECT COALESCE(xp, 0) AS xp, COALESCE(bread, 0) AS bread,
                      COALESCE(level, 1) AS level, COALESCE(badge, 1) AS badge
               FROM users WHERE sub = %s AND status = 'active'""", (sub,))
        return rows[0] if rows else None

    def streak(self, sub: str) -> dict:
        """The streak as the app shows it: the backend's get_user_streak."""
        rows = self._run(f"""
            WITH days AS (
              SELECT activity_date AS day, true AS counted FROM user_streak_days
              WHERE user_sub = %(sub)s
              UNION ALL
              SELECT pc.uploaded_on, false FROM post_credit pc
              WHERE pc.user_sub = %(sub)s AND {IN_REVIEW}
            ), per_day AS (SELECT day, bool_or(counted) AS counted FROM days GROUP BY day
            ), runs AS (
              SELECT max(day) AS last_day, (count(*) FILTER (WHERE counted))::int AS counted_days
              FROM (SELECT day, counted, day - row_number() OVER (ORDER BY day)::int AS run
                    FROM per_day) d GROUP BY run
            )
            SELECT GREATEST(
                     CASE WHEN s.last_activity_date >= t.today - 1 THEN s.current_streak ELSE 0 END,
                     COALESCE((SELECT r.counted_days FROM runs r WHERE r.last_day >= t.today - 1
                               ORDER BY r.last_day DESC LIMIT 1), 0)) AS current_streak,
                   s.longest_streak, s.total_active_days,
                   COALESCE(s.last_activity_date = t.today, false) AS completed_today
            FROM user_streaks s
            CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE s.timezone)::date AS today) t
            WHERE s.user_sub = %(sub)s""", {"sub": sub})
        return rows[0] if rows else {}

    def milestones(self, sub: str) -> list[int]:
        return [r["milestone"] for r in self._run(
            "SELECT milestone FROM user_streak_rewards WHERE user_sub = %s", (sub,))]

    def post_rewards(self, sub: str, limit: int = 10) -> list[dict]:
        return self._run(
            """SELECT pc.post_id, p.dish_name, pc.credited_at, pc.popup
               FROM post_credit pc JOIN post p ON p.id = pc.post_id
               WHERE pc.user_sub = %s AND pc.popup IS NOT NULL
               ORDER BY pc.credited_at DESC LIMIT %s""", (sub, limit))

    def in_review(self, sub: str) -> int:
        return self._run(f"SELECT count(*) AS n FROM post_credit pc "
                         f"WHERE pc.user_sub = %s AND {IN_REVIEW}", (sub,))[0]["n"]

    def actions(self, sub: str, days: int = 30) -> dict[str, int]:
        """How often the user did each thing that pays."""
        return {r["action"]: r["n"] for r in self._run(
            """SELECT action_type::text AS action, count(*) AS n FROM user_actions
               WHERE user_sub = %s AND created_at > now() - make_interval(days => %s)
               GROUP BY 1""", (sub, days))}
