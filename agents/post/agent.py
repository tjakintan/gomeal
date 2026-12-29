"""Finds GoMeal posts and shows them as the app's feed cards."""
from __future__ import annotations

from typing import Callable

from agents.context.agent import (
    ALLERGIES, DIETS, Action, Agent, Turn, int_arg, strings, text_arg)
from agents.context.allergens import matches

DIET_FILTER = {"type": "array", "items": {"type": "string", "enum": DIETS}}


class PostAgent(Agent):
    NAME = "post"

    def __init__(self, store, embed: Callable[[str], list[float]]) -> None:
        """store: PostStore. embed: text -> 768 floats."""
        self.store, self.embed = store, embed

    def actions(self) -> list[Action]:
        return [
            Action("search_posts", "Find real dishes that cooks posted.", self.search, {
                "query": {"type": "string", "description": "The dish, ingredients or craving"},
                "diets": DIET_FILTER, "allergies": ALLERGIES}, ["query"]),
            Action("get_trending_posts", "The posts people are loving, cooking and sharing now.",
                   self.trending, {
                       "limit": {"type": "integer", "description": "1 to 10, normally 5"},
                       "diets": DIET_FILTER, "allergies": ALLERGIES}),
            Action("get_post", "Read one post in full: ingredients, steps, nutrition and cook. It "
                   "becomes the post the conversation is about.", self.read, {
                       "post_id": {"type": "integer", "description": "A post that a tool returned. "
                                   "Leave it out for the post the user has open"},
                       "allergies": ALLERGIES}),
        ]

    def search(self, args: dict, turn: Turn) -> dict:
        query = text_arg(args, "query", 300)
        if not query:
            raise ValueError("query is required")
        tags, terms = turn.add_allergies(strings(args.get("allergies")))
        return self._show(turn, self.store.search_posts(
            turn.sub, self.embed(query), tags, terms, self._diets(args)))

    def trending(self, args: dict, turn: Turn) -> dict:
        tags, terms = turn.add_allergies(strings(args.get("allergies")))
        return self._show(turn, self.store.trending_posts(
            turn.sub, tags, terms, self._diets(args), int_arg(args, "limit", 5, 1, 10)))

    def show_posts(self, turn: Turn, ids: list[int], limit: int = 5) -> dict:
        """For other agents: shows these posts, best first, without any the user must not see."""
        tags, terms = turn.add_allergies([])
        return self._show(turn, self.store.posts_by_ids(turn.sub, ids, tags, terms, [], limit))

    @staticmethod
    def _diets(args: dict) -> list[str]:
        return [d for d in strings(args.get("diets")) if d in DIETS]

    def _show(self, turn: Turn, rows: list[dict]) -> dict:
        cards = self.store.cards(turn.sub, [row["id"] for row in rows]) if rows else {}
        results = []
        for row in rows:
            card = cards.get(row["id"])
            if not card:
                continue
            check = ("not_requested" if not turn.allergies
                     else "unknown" if row["has_unknown"] else "no_match_found")
            # The first five keys are what chat_posts had before it carried whole feed cards.
            turn.posts[row["id"]] = {
                "id": row["id"], "dish_name": row["dish_name"], "difficulty": row["difficulty"],
                "image_url": card["info"]["dish_media_url"], "allergen_check": check, **card}
            result = {
                "id": row["id"], "dish_name": row["dish_name"], "cook": card["profile_name"],
                "description": (row["description"] or "")[:200], "difficulty": row["difficulty"],
                "ingredients": [str(i.get("name", ""))[:60] for i in row["ingredients"]
                                if isinstance(i, dict)][:20],
                "likes": card["action_counts"]["post_love"],
                "times_cooked": card["action_counts"]["post_cook"], "allergen_check": check}
            if row["similarity"] is not None:
                result["similarity"] = round(row["similarity"], 2)
            results.append(result)
        return {"posts": results}

    def read(self, args: dict, turn: Turn) -> dict:
        post_id = args.get("post_id") if type(args.get("post_id")) is int else turn.post_id
        if post_id is None:
            raise ValueError("no post is open, so post_id is required")
        _, terms = turn.add_allergies(strings(args.get("allergies")))
        post = self.store.full_post(turn.sub, post_id)
        if not post:
            raise ValueError("there is no such post")
        turn.post_id = post_id
        turn.show("chat_post", {"post": post["card"]})
        names = [str(i.get("name") or "") for i in post["ingredients"] if isinstance(i, dict)]
        result = {
            "id": post_id, "cook": post["profile_name"],
            **{k: post[k] for k in ("dish_name", "difficulty", "nutrition", "dietary",
                                    "action_counts")},
            "description": post["description"][:500],
            "ingredients": [{"name": str(i.get("name") or "")[:60], "quantity": i.get("quantity"),
                             "unit": i.get("unit")}
                            for i in post["ingredients"] if isinstance(i, dict)][:40],
            "steps": [str(s.get("description") or "")[:300] for s in post["steps"]
                      if isinstance(s, dict)][:25]}
        if turn.allergies:
            result["allergen_warning"] = (matches([post["dish_name"] or "", *names], terms)
                                          or "no match found, which does not mean safe")
        return result
