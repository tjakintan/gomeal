"""SQL for finding posts. Every query sees only what the user's own feed could show."""
from __future__ import annotations

import re
from typing import Any

from agents.context.store import VISIBLE_POST, Store
from schemas import FeedCard, FullPost

FOUND = f"""
WITH eligible AS MATERIALIZED (
  SELECT p.id, p.dish_name, p.description, p.difficulty, p.ingredients, p.created_at,
         e.embedding, a.has_unknown
  FROM post p
  LEFT JOIN post_embeddings e ON e.post_id = p.id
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
  WHERE {VISIBLE_POST}
    AND NOT a.has_match
    AND NOT EXISTS (SELECT 1 FROM unnest(%(terms)s::text[]) term
                    WHERE strpos(lower(p.dish_name), term) > 0)
    AND NOT EXISTS (SELECT 1 FROM unnest(%(diets)s::text[]) diet
                    WHERE COALESCE(p.dietary->>diet, 'false') <> 'true')
)
SELECT id, dish_name, description, difficulty, ingredients, has_unknown, """

SEARCH = FOUND + """
       (1 - (embedding <=> %(vec)s::vector))::float8 AS similarity
FROM eligible WHERE embedding IS NOT NULL
ORDER BY embedding <=> %(vec)s::vector LIMIT %(limit)s"""

BY_IDS = FOUND + """NULL AS similarity
FROM eligible WHERE id = ANY(%(ids)s::int[])
ORDER BY array_position(%(ids)s::int[], id) LIMIT %(limit)s"""

# What people do with a post, weighted as in the backend's ACTION_WEIGHTS, halving every 14 days.
# post.trend_rank is not used: it is only right for the last user the feed was ranked for.
TRENDING = FOUND + """NULL AS similarity
FROM eligible
LEFT JOIN LATERAL (
  SELECT sum(CASE x.action_type::text WHEN 'post_love' THEN 1.5 WHEN 'post_cook' THEN 5.0
                  WHEN 'post_star' THEN 2.5 WHEN 'post_share' THEN 2.0 ELSE 0.5 END
             * power(0.5, extract(epoch FROM now()::timestamp - x.created_at) / 1209600)) AS heat
  FROM post_actions x WHERE x.post_id = eligible.id
) t ON true
WHERE t.heat > 0
ORDER BY t.heat DESC, id DESC LIMIT %(limit)s"""

CARDS = f"""
SELECT p.id, p.user_sub, p.dish_name, p.description, p.difficulty, p.image_url, p.media_type, p.ai_tags,
       p.media_duration, p.dietary, jsonb_array_length(p.ingredients) AS num_ingredients,
       p.ingredients, p.steps, p.nutrition,
       u.profile_name, u.profile_img_url, u.first_name, u.last_name, u.level, u.xp, u.badge,
       u.tag_color, u.avatar, pe.scope_tags, v.status AS video_status, v.renditions,
       (SELECT jsonb_object_agg(c.action_type, c.n) FROM (
          SELECT action_type, count(*) AS n FROM post_actions
          WHERE post_id = p.id GROUP BY action_type) c) AS action_counts,
       (SELECT array_agg(x.action_type::text) FROM post_actions x
        WHERE x.post_id = p.id AND x.user_sub = %(sub)s) AS user_actions
FROM post p
JOIN users u ON u.sub = p.user_sub
LEFT JOIN post_embeddings pe ON pe.post_id = p.id
LEFT JOIN video v ON v.video_id = p.video_id
WHERE p.id = ANY(%(ids)s::int[]) AND {VISIBLE_POST}"""

SCOPES = FeedCard.model_fields["category"].annotation.__args__[0].__args__


def _video(url: str, status: str | None, qualities: list | None) -> dict | None:
    """As the backend's buildVideoAsset."""
    if not status or not re.search(r"original\.mp4$", url or ""):
        return None
    base = url.removesuffix("original.mp4")
    qualities = sorted((q for q in qualities or [] if isinstance(q, str)),
                       key=lambda q: int(re.match(r"\d*", q)[0] or 0))
    return {"status": status, "poster_url": f"{base}poster.jpg" if status == "ready" else None,
            "renditions": [{"quality": q, "url": f"{base}quality/{q}.mp4"} for q in qualities]}


def _category(tags: Any) -> str | None:
    """As the backend's pickScope."""
    if not isinstance(tags, dict):
        return None
    names = [name for key in ("dish_type", "lifestyle", "intent", "audience", "cuisine")
             for name in (tags.get(key) if isinstance(tags.get(key), list) else [])]
    return next((n for n in names if n in SCOPES), None)


def nutrition_data(stored: dict | None) -> dict:
    """post.nutrition is flat, the app's NutritionData is nested."""
    stored = stored or {}
    keys = ("protein_g", "carbs_g", "sugar_g", "fat_g", "saturated_fat_g", "fiber_g",
            "cholesterol_mg", "sodium_mg")
    return {"servings": stored.get("servings") or 0,
            "per_serving": {"calories": stored.get("calories_per_serving") or 0,
                            **{k: stored.get(k) or 0 for k in keys}}}


def _card(row: dict) -> dict:
    return {
        "post_id": row["id"], "user_sub": row["user_sub"],
        "firstName": row["first_name"] or "", "lastName": row["last_name"],
        "info": {"dish_media_url": row["image_url"] or "", "dish_media_type": row["media_type"],
                 "dish_media_duration": row["media_duration"],
                 "dish_video": _video(row["image_url"], row["video_status"], row["renditions"]),
                 "dish_name": row["dish_name"] or "", "dish_description": row["description"] or "",
                 "dish_difficulty": row["difficulty"] or ""},
        "dietary": {**(row["dietary"] or {}), "other": (row["dietary"] or {}).get("other") or ""},
        "num_ingredients": row["num_ingredients"],
        "profile_name": row["profile_name"] or "", "profile_image_url": row["profile_img_url"],
        "level": row["level"] or 1, "xp": row["xp"] or 0, "badge": row["badge"] or 1,
        "avatar": row["avatar"], "tag_color": row["tag_color"],
        "user_actions": row["user_actions"] or [], "action_counts": row["action_counts"] or {},
        "category": _category(row["scope_tags"]), "ai_tags": row.get("ai_tags") or []}


class PostStore(Store):
    def _find(self, sql, sub, tags, terms, diets, limit, **more) -> list[dict]:
        return self._run(sql, {"sub": sub, "tags": tags, "terms": terms, "diets": diets,
                               "limit": limit, **more})

    def search_posts(self, sub, vector, tags, terms, diets, limit=5) -> list[dict]:
        return self._find(SEARCH, sub, tags, terms, diets, limit,
                          vec="[" + ",".join(map(str, vector)) + "]")

    def trending_posts(self, sub, tags, terms, diets, limit=5) -> list[dict]:
        return self._find(TRENDING, sub, tags, terms, diets, limit)

    def posts_by_ids(self, sub, ids, tags, terms, diets, limit=5) -> list[dict]:
        return self._find(BY_IDS, sub, tags, terms, diets, limit, ids=ids)

    def cards(self, sub: str, ids: list[int]) -> dict[int, dict]:
        """Post id -> the app's FeedCard."""
        rows = self._run(CARDS, {"sub": sub, "ids": ids})
        return {r["id"]: FeedCard.model_validate(_card(r)).model_dump(mode="json") for r in rows}

    def full_post(self, sub: str, post_id: int) -> dict | None:
        """The app's FullPost, with single fields added under the names the agents use."""
        rows = self._run(CARDS, {"sub": sub, "ids": [post_id]})
        if not rows:
            return None
        row = rows[0]
        nutrition = nutrition_data(row["nutrition"])
        card = FullPost.model_validate({**_card(row), "nutrition": [nutrition]}).model_dump(mode="json")
        card["ingredients"], card["steps"] = row["ingredients"] or [], row["steps"] or []
        return {"card": card, "dish_name": row["dish_name"], "description": row["description"] or "",
                "difficulty": row["difficulty"], "ingredients": card["ingredients"],
                "steps": card["steps"], "nutrition": nutrition, "dietary": card["dietary"],
                "profile_name": row["profile_name"], "action_counts": card["action_counts"]}
