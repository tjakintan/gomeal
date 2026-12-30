"""Finds GoMeal posts and shows them as the app's feed cards."""
from __future__ import annotations

from collections import Counter
from typing import Callable

from agents.cart.agent import CURRENCY, GRAMS, line_price
from agents.context.agent import (
    ALLERGIES, DIETS, Action, Agent, Turn, int_arg, strings, text_arg)
from agents.context.allergens import matches

DIET_FILTER = {"type": "array", "items": {"type": "string", "enum": DIETS}}
OPEN_POST = {"type": "integer", "description": "A post that a tool returned. Leave it out for the "
             "post the user has open"}

# Per serving. A fifth of the FDA's daily value counts as high.
HEALTH = (("protein_g", 10, "high in protein"), ("fiber_g", 5.6, "high in fiber"),
          ("saturated_fat_g", 4, "high in saturated fat"), ("sodium_mg", 460, "high in sodium"),
          ("cholesterol_mg", 60, "high in cholesterol"))
MAX_PER_SERVING = 100  # in CURRENCY. More than this means a mistyped amount, such as kg for g
SPOONS = {"tsp": 5, "teaspoon": 5, "tbsp": 15, "tablespoon": 15, "cup": 240}  # in ml, as on the labels


def health_notes(per_serving: dict) -> list[str]:
    return [note for key, high, note in HEALTH if (per_serving.get(key) or 0) >= high]


def amount(ingredient: dict) -> tuple[float, str] | None:
    """How much of it, in a unit that line_price knows. None when that cannot be told."""
    try:
        quantity = float(ingredient.get("quantity"))
    except (TypeError, ValueError):
        return None
    unit = str(ingredient.get("unit") or "").strip().lower()
    unit = unit if unit in GRAMS or unit in SPOONS else unit.removesuffix("s")
    if unit in SPOONS:
        quantity, unit = quantity * SPOONS[unit], "ml"
    return (quantity, unit) if unit in GRAMS and 0 < quantity <= 100_000 else None


class PostAgent(Agent):
    NAME = "post"

    def __init__(self, store, embed: Callable[[str], list[float]],
                 find_prices: Callable[[list[str]], dict[str, dict]]) -> None:
        """store: PostStore. embed: text -> 768 floats. find_prices: as in CartAgent."""
        self.store, self.embed, self.find_prices = store, embed, find_prices

    def actions(self) -> list[Action]:
        return [
            Action("search_posts", "Find real dishes that cooks posted.", self.search, {
                "query": {"type": "string", "description": "The dish, ingredients or craving"},
                "diets": DIET_FILTER, "allergies": ALLERGIES}, ["query"]),
            Action("search_analyze", "Find dishes for a search and what they have in common. For an "
                   "overview of what cooks make with an ingredient, or of a kind of dish.",
                   self.search_analyze, {
                       "query": {"type": "string", "description": "What was searched for"},
                       "diets": DIET_FILTER, "allergies": ALLERGIES}, ["query"]),
            Action("get_trending_posts", "The posts people are loving, cooking and sharing now.",
                   self.trending, {
                       "limit": {"type": "integer", "description": "1 to 10, normally 5"},
                       "diets": DIET_FILTER, "allergies": ALLERGIES}),
            Action("get_post", "Read one post in full: ingredients, steps, nutrition and cook. It "
                   "becomes the post the conversation is about.", self.read, {
                       "post_id": OPEN_POST, "allergies": ALLERGIES}),
            Action("post_analyze", "Read one post in full, with what it means for health and what "
                   "it costs to make. For an overview or an opinion of a dish.", self.analyze, {
                       "post_id": OPEN_POST, "allergies": ALLERGIES}),
        ]

    def search(self, args: dict, turn: Turn) -> dict:
        query = text_arg(args, "query", 300)
        if not query:
            raise ValueError("query is required")
        tags, terms = turn.add_allergies(strings(args.get("allergies")))
        return self._show(turn, self.store.search_posts(
            turn.sub, self.embed(query), tags, terms, self._diets(args)))

    def search_analyze(self, args: dict, turn: Turn) -> dict:
        posts = self.search(args, turn)["posts"]
        names = Counter(n for p in posts for n in {i.strip().lower() for i in p["ingredients"]} if n)
        return {"posts": posts,
                "common_ingredients": [n for n, count in names.most_common(6) if count > 1],
                "difficulties": dict(Counter(p["difficulty"] for p in posts if p["difficulty"]))}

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
        post, result = self._open(args, turn)
        turn.show("chat_post", {"post": post["card"]})
        return result

    def analyze(self, args: dict, turn: Turn) -> dict:
        looking_at = turn.post_id
        post, result = self._open(args, turn)
        if turn.post_id != looking_at:      # the user already sees the post they have open
            turn.show("chat_post", {"post": post["card"]})
        else:
            result["card"] = "none was added: the user has this post open, so do not mention a card"
        per_serving = post["nutrition"]["per_serving"]
        known = per_serving["calories"] > 0
        if not known:       # zeros would read as a dish without calories
            result["nutrition"] = None
        result["health"] = health_notes(per_serving) if known else "not known for this post"
        result["cost"] = self._cost(post) or "not known for this post"
        return result

    def _cost(self, post: dict) -> dict | None:
        """At catalog prices, for the amounts used. None when too little of the dish has
        a price, or when the total cannot be right."""
        items = [i for i in post["ingredients"] if isinstance(i, dict) and i.get("name")]
        names = list(dict.fromkeys(str(i["name"]).strip().lower() for i in items))
        try:
            found = self.find_prices(names) if names else {}
        except Exception as exc:    # the rest of the analysis is still worth having
            print(f"[post] prices unavailable: {type(exc).__name__}: {exc}")
            return None
        total, missing = 0.0, []
        for item in items:
            much = amount(item)
            price = (found.get(str(item["name"]).strip().lower()) or {}).get("price")
            if much is None or price is None:
                missing.append(str(item["name"])[:60])
            else:
                total += line_price(float(price), *much)
        if not items or len(missing) * 2 > len(items):
            return None
        servings = post["nutrition"]["servings"]
        if total / (servings or 1) > MAX_PER_SERVING:
            return None
        return {"total": round(total, 2), "currency": CURRENCY,
                "per_serving": round(total / servings, 2) if servings else None,
                "without_a_price": missing, "note": "estimate for the amounts used, not whole packs"}

    def _open(self, args: dict, turn: Turn) -> tuple[dict, dict]:
        """The post, and what the model gets to know about it."""
        post_id = args.get("post_id") if type(args.get("post_id")) is int else turn.post_id
        if post_id is None:
            raise ValueError("no post is open, so post_id is required")
        _, terms = turn.add_allergies(strings(args.get("allergies")))
        post = self.store.full_post(turn.sub, post_id)
        if not post:
            raise ValueError("there is no such post")
        turn.post_id = post_id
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
        return post, result
