"""SQL for conversations, messages and what is remembered about a user."""
from __future__ import annotations

from psycopg2.extras import Json

from agents.context.store import VISIBLE_POST, Store
from agents.post.store import PostStore

class ChatStore(Store):
    def __init__(self, query) -> None:
        super().__init__(query)
        self.posts = PostStore(query)

    def messages_today(self, sub: str) -> int:
        return self._run(
            """SELECT count(*) AS n FROM ai_messages m
               JOIN ai_conversations c ON c.id = m.conversation_id
               WHERE c.user_sub = %s AND m.role = 'user'
                 AND m.created_at > now() - interval '1 day'""", (sub,))[0]["n"]

    def open_conversation(self, sub: str, conversation_id: str | None, title: str) -> dict | None:
        """{id, summary, active_post_id}, or None when the conversation is not this user's."""
        if conversation_id:
            rows = self._run("SELECT id::text, summary, active_post_id FROM ai_conversations "
                             "WHERE id::text = %s AND user_sub = %s", (conversation_id, sub))
        else:
            rows = self._run("INSERT INTO ai_conversations (user_sub, title) VALUES (%s, %s) "
                             "RETURNING id::text, summary, active_post_id", (sub, title[:80]))
        return rows[0] if rows else None

    def history(self, conversation_id: str, limit: int) -> list[dict]:
        """The messages that are not in the summary yet, oldest first."""
        rows = self._run(
            """SELECT id::text, role, content, metadata FROM ai_messages
               WHERE conversation_id = %(id)s AND created_at > COALESCE(
                   (SELECT max(created_at) FROM ai_messages
                    WHERE conversation_id = %(id)s AND metadata ? 'summarized'), '-infinity')
               ORDER BY created_at DESC LIMIT %(limit)s""", {"id": conversation_id, "limit": limit})
        return rows[::-1]

    def summary(self, conversation_id: str) -> str | None:
        return self._run("SELECT summary FROM ai_conversations WHERE id = %s",
                         (conversation_id,))[0]["summary"]

    def save_summary(self, conversation_id: str, summary: str, last_message_id: str) -> None:
        """One statement, so a reply never sees the new summary with the old messages."""
        self._run(
            """WITH marked AS (
                 UPDATE ai_messages
                 SET metadata = COALESCE(metadata, '{}') || '{"summarized": true}'
                 WHERE id = %s AND conversation_id = %s)
               UPDATE ai_conversations SET summary = %s WHERE id = %s RETURNING id""",
            (last_message_id, conversation_id, summary, conversation_id))

    def visible_post(self, sub: str, post_id: int) -> dict | None:
        rows = self._run(f"SELECT p.id, p.dish_name FROM post p WHERE p.id = %(id)s AND {VISIBLE_POST}",
                         {"sub": sub, "id": post_id})
        return rows[0] if rows else None

    def set_active_post(self, conversation_id: str, post_id: int) -> None:
        self._run("UPDATE ai_conversations SET active_post_id = %s WHERE id = %s RETURNING id",
                  (post_id, conversation_id))

    # ---------------------------------------------------------------- chat history in the app
    def conversations(self, sub: str, limit: int = 200) -> list[dict]:
        rows = self._run("SELECT id::text, title, updated_at FROM ai_conversations c "
                         "WHERE user_sub = %s AND EXISTS (SELECT 1 FROM ai_messages m "
                         "WHERE m.conversation_id = c.id) ORDER BY updated_at DESC LIMIT %s", (sub, limit))
        return [{**r, "updated_at": r["updated_at"].isoformat()} for r in rows]

    def media_keys(self, sub: str, conversation_id: str) -> list[str]:
        rows = self._run(
            """SELECT m.metadata->>'media_key' AS key FROM ai_messages m
               JOIN ai_conversations c ON c.id = m.conversation_id
               WHERE c.id::text = %s AND c.user_sub = %s AND m.metadata ? 'media_key'""",
            (conversation_id, sub))
        return [r["key"] for r in rows if r["key"]]

    def delete_conversation(self, sub: str, conversation_id: str) -> bool:
        """For good, with its messages."""
        return bool(self._run("DELETE FROM ai_conversations WHERE id::text = %s AND user_sub = %s "
                              "RETURNING id", (conversation_id, sub)))

    def open_history(self, sub: str, conversation_id: str, limit: int = 100) -> list[dict] | None:
        """The last messages with their cards as the live events sent them, or None when the
        conversation is not this user's."""
        if not self._run("SELECT 1 AS ok FROM ai_conversations WHERE id::text = %s AND user_sub = %s",
                         (conversation_id, sub)):
            return None
        rows = self._run(
            """SELECT m.id::text, m.role, m.content, m.metadata, m.created_at, m.rating,
                      (SELECT jsonb_agg(jsonb_build_object(
                                'id', r.id, 'ai_generated', true, 'dish_name', r.dish_name,
                                'description', r.description, 'difficulty', r.difficulty,
                                'ingredients', r.ingredients, 'steps', r.steps,
                                'nutrition', r.nutrition, 'dietary', r.dietary))
                       FROM ai_recipes r WHERE r.message_id = m.id) AS recipes
               FROM ai_messages m WHERE m.conversation_id::text = %s
               ORDER BY m.created_at DESC LIMIT %s""", (conversation_id, limit))[::-1]
        ids = list({i for r in rows for i in (r["metadata"] or {}).get("post_ids", [])})
        posts = self.posts.cards(sub, ids) if ids else {}  # read again: a post may be gone by now
        out = []
        for r in rows:
            meta = r["metadata"] or {}
            found = [{"id": i, "dish_name": posts[i]["info"]["dish_name"],
                      "difficulty": posts[i]["info"]["dish_difficulty"],
                      "image_url": posts[i]["info"]["dish_media_url"],
                      "allergen_check": "unknown", **posts[i]}
                     for i in meta.get("post_ids", []) if i in posts]
            out.append({
                "id": r["id"], "role": r["role"], "content": r["content"],
                "created_at": r["created_at"].isoformat(),
                "media": meta.get("media"), "media_url": meta.get("media_url"),
                "media_key": meta.get("media_key"),
                "rating": r["rating"],
                "cards": ([{"event": "chat_posts", "data": {"posts": found}}] if found else [])
                + meta.get("cards", [])
                + [{"event": "chat_recipe", "data": recipe} for recipe in r["recipes"] or []]})
        return out

    def add_message(self, conversation_id: str, role: str, content: str, metadata=None) -> str:
        return self._run(
            """WITH touched AS (UPDATE ai_conversations SET updated_at = now() WHERE id = %s)
               INSERT INTO ai_messages (conversation_id, role, content, metadata)
               VALUES (%s, %s, %s, %s) RETURNING id::text""",
            (conversation_id, conversation_id, role, content,
             Json(metadata) if metadata is not None else None))[0]["id"]

    def reply_text(self, sub: str, message_id: str) -> str | None:
        """One of ChefNex's replies, or None when it is not in the user's own chats."""
        rows = self._run(
            """SELECT m.content FROM ai_messages m
               JOIN ai_conversations c ON c.id = m.conversation_id
               WHERE m.id = %s::uuid AND m.role = 'assistant' AND c.user_sub = %s""",
            (message_id, sub))
        return rows[0]["content"] if rows else None

    def rate_message(self, sub: str, message_id: str, rating: int) -> bool:
        """1 or -1, and 0 takes the rating back. Only replies in the user's own chats."""
        return bool(self._run(
            """UPDATE ai_messages m
               SET rating = NULLIF(%(rating)s, 0)
               FROM ai_conversations c
               WHERE m.id = %(id)s::uuid AND m.role = 'assistant'
                 AND c.id = m.conversation_id AND c.user_sub = %(sub)s
               RETURNING m.id""", {"id": message_id, "sub": sub, "rating": rating}))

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
