"""All chat SQL. query is services.db.query: (sql, params) -> list of dict rows."""
from __future__ import annotations

from psycopg2.extras import Json

SEARCH = """
WITH eligible AS MATERIALIZED (
  SELECT p.id, p.dish_name, p.description, p.difficulty, p.image_url, p.ingredients,
         e.embedding, a.has_unknown
  FROM post p
  JOIN post_embeddings e ON e.post_id = p.id
  LEFT JOIN users u ON u.sub = p.user_sub
  CROSS JOIN LATERAL (
    SELECT COALESCE(bool_or(
             COALESCE(g.allergens && %(tags)s::text[], false)
             OR EXISTS (SELECT 1 FROM unnest(%(terms)s::text[]) term
                        WHERE strpos(lower(concat_ws(' ', i.item->>'name', g.name,
                                                     g.normalized_name)), term) > 0)
           ), false) AS has_match,
           COALESCE(bool_or(g.allergens IS NULL), true) AS has_unknown
    FROM jsonb_array_elements(p.ingredients) AS i(item)
    LEFT JOIN ingredient g ON g.id::text = i.item->>'id'
  ) a
  WHERE p.status = 'active' AND p.deleted_at IS NULL
    AND (u.sub IS NULL OR u.status = 'active')
    AND NOT a.has_match
    AND NOT EXISTS (SELECT 1 FROM unnest(%(terms)s::text[]) term
                    WHERE strpos(lower(p.dish_name), term) > 0)
    AND NOT EXISTS (SELECT 1 FROM unnest(%(diets)s::text[]) diet
                    WHERE COALESCE(p.dietary->>diet, 'false') <> 'true')
    AND NOT EXISTS (SELECT 1 FROM user_blocks b
                    WHERE (b.blocker_sub = %(sub)s AND b.blocked_sub = p.user_sub)
                       OR (b.blocker_sub = p.user_sub AND b.blocked_sub = %(sub)s))
)
SELECT id, dish_name, description, difficulty, image_url, ingredients, has_unknown,
       (1 - (embedding <=> %(vec)s::vector))::float8 AS similarity
FROM eligible ORDER BY embedding <=> %(vec)s::vector LIMIT %(limit)s"""


class ChatStore:
    def __init__(self, query) -> None:
        self.query = query

    def _run(self, sql, params=()) -> list[dict]:
        return [dict(row) for row in self.query(sql, params) or []]

    def messages_today(self, sub: str) -> int:
        return self._run(
            """SELECT count(*) AS n FROM ai_messages m
               JOIN ai_conversations c ON c.id = m.conversation_id
               WHERE c.user_sub = %s AND m.role = 'user'
                 AND m.created_at > now() - interval '1 day'""", (sub,))[0]["n"]

    def open_conversation(self, sub: str, conversation_id: str | None, title: str) -> str | None:
        """The id, or None when the conversation is not this user's."""
        if conversation_id:
            rows = self._run("SELECT id::text FROM ai_conversations "
                             "WHERE id::text = %s AND user_sub = %s", (conversation_id, sub))
        else:
            rows = self._run("INSERT INTO ai_conversations (user_sub, title) VALUES (%s, %s) "
                             "RETURNING id::text", (sub, title[:80]))
        return rows[0]["id"] if rows else None

    def history(self, conversation_id: str, limit: int) -> list[dict]:
        rows = self._run("SELECT role, content FROM ai_messages WHERE conversation_id = %s "
                         "ORDER BY created_at DESC LIMIT %s", (conversation_id, limit))
        return rows[::-1]

    def add_message(self, conversation_id: str, role: str, content: str, metadata=None) -> str:
        return self._run(
            """WITH touched AS (UPDATE ai_conversations SET updated_at = now() WHERE id = %s)
               INSERT INTO ai_messages (conversation_id, role, content, metadata)
               VALUES (%s, %s, %s, %s) RETURNING id::text""",
            (conversation_id, conversation_id, role, content,
             Json(metadata) if metadata is not None else None))[0]["id"]

    def memory(self, sub: str) -> list[dict]:
        """Confirmed facts, plus every allergy: an unconfirmed one still counts."""
        return self._run("SELECT kind, value FROM ai_user_memory WHERE user_sub = %s "
                         "AND (confirmed OR kind = 'allergy') ORDER BY created_at LIMIT 50", (sub,))

    def remember(self, sub: str, kind: str, value: str) -> str | None:
        """The new row's id, or None if it was already known."""
        rows = self._run("INSERT INTO ai_user_memory (user_sub, kind, value) VALUES (%s, %s, %s) "
                         "ON CONFLICT DO NOTHING RETURNING id::text", (sub, kind, value))
        return rows[0]["id"] if rows else None

    def answer_memory(self, sub: str, memory_id: str, keep: bool) -> bool:
        sql = ("UPDATE ai_user_memory SET confirmed = true" if keep
               else "DELETE FROM ai_user_memory")
        return bool(self._run(sql + " WHERE id::text = %s AND user_sub = %s RETURNING id",
                              (memory_id, sub)))

    def search_posts(self, sub, vector, tags, terms, diets, limit=5) -> list[dict]:
        return self._run(SEARCH, {
            "sub": sub, "vec": "[" + ",".join(map(str, vector)) + "]",
            "tags": tags, "terms": terms, "diets": diets, "limit": limit})

    def add_recipe(self, sub: str, message_id: str, r: dict) -> str:
        return self._run(
            """INSERT INTO ai_recipes (user_sub, message_id, dish_name, description, difficulty,
                                       ingredients, steps, nutrition, dietary)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id::text""",
            (sub, message_id, r["dish_name"][:255], r["description"], r["difficulty"],
             Json(r["ingredients"]), Json(r["steps"]), Json(r["nutrition"]),
             Json(r["dietary"])))[0]["id"]
