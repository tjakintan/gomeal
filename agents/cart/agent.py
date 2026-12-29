"""The user's grocery carts, and what a dish or a list would cost."""
from __future__ import annotations

import os
from typing import Callable

from agents.context.agent import Action, Agent, Turn, text_arg
from agents.context.allergens import matches, resolve
from schemas import CostEstimate

CURRENCY = os.getenv("PRICE_CURRENCY", "USD")
MAX_ITEMS = 40
# As calculateCartItemPrice in the backend's cart.ts: catalog prices are for 100 g, and
# anything counted in pieces is taken to weigh 100 g each.
GRAMS = {"g": 1, "kg": 1000, "oz": 28.3495, "lb": 453.592, "ml": 1, "l": 1000,
         "": 100, "piece": 100, "whole": 100}


def line_price(price_per_100g: float, quantity: float, unit: str) -> float:
    return round(price_per_100g * quantity * GRAMS[unit] / 100, 2)


ITEMS = {"type": "array", "description": "Every ingredient", "items": {
    "type": "object", "required": ["name", "quantity", "unit", "price_per_100g"], "properties": {
        "name": {"type": "string", "description": "Short common name, such as chicken breast"},
        "quantity": {"type": "number", "description": "The amount the dish uses"},
        "unit": {"type": "string", "enum": [u for u in GRAMS if u],
                 "description": "g or ml whenever you can: convert spoons, cups and pieces, so "
                 "1 tbsp oil is 15 ml and 2 onions are 300 g"},
        "price_per_100g": {"type": "number", "description": f"Your own estimate of a normal "
                           f"supermarket price in {CURRENCY} for 100 g or 100 ml. Only used when "
                           "the catalog has no price"}}}}
CART = {"type": "string", "description": "The name of one of the user's carts"}


class CartAgent(Agent):
    NAME = "cart"

    def __init__(self, store, find_prices: Callable[[list[str]], dict[str, dict]]) -> None:
        """store: CartStore. find_prices: lowercase names -> {name: catalog match, or {}}."""
        self.store, self.find_prices = store, find_prices

    def actions(self) -> list[Action]:
        return [
            Action("get_cart", "Read the user's own carts: items, amounts and prices.", self.carts),
            Action("estimate_cost", "Price a dish or a shopping list, without making a cart.",
                   self.cost, {
                       "title": {"type": "string",
                                 "description": "The dish or list, such as Jollof rice"},
                       "items": ITEMS}, ["title", "items"]),
            Action("create_cart", "Make a new cart, with items or empty.", self.create, {
                "name": {"type": "string", "description": "Such as Jollof rice"},
                "items": ITEMS}, ["name"]),
            Action("add_to_cart", "Add items to one of the user's carts.", self.add,
                   {"cart": CART, "items": ITEMS}, ["cart", "items"]),
            Action("rename_cart", "Give one of the user's carts another name.", self.rename, {
                "cart": CART, "new_name": {"type": "string"}}, ["cart", "new_name"]),
            Action("delete_cart", "Delete one of the user's carts with everything in it. This "
                   "cannot be undone.", self.delete, {"cart": CART}, ["cart"]),
        ]

    # ---------------------------------------------------------------- reading
    def carts(self, args: dict, turn: Turn) -> dict:
        carts = self.store.carts(turn.sub)
        turn.show("chat_carts", {"carts": carts, "currency": CURRENCY})
        return {"currency": CURRENCY, "carts": [self._brief(cart) for cart in carts]}

    @staticmethod
    def _brief(cart: dict) -> dict:
        return {"name": cart["name"][:60],
                "total": round(sum(i["price"] or 0 for i in cart["items"]), 2),
                "items_without_price": sum(i["price"] is None for i in cart["items"]),
                "items": [{"name": (i["ingredient"] or {}).get("name") or "unknown item",
                           "quantity": i["quantity"], "unit": i["unit"], "price_of_line": i["price"],
                           "checked": i["checked"]} for i in cart["items"]][:60]}

    def cost(self, args: dict, turn: Turn) -> dict:
        title, items = text_arg(args, "title"), self._priced(args.get("items"))
        if not title or not items:
            raise ValueError("a title and at least one item are required")
        estimate = CostEstimate(
            title=title, items=items, currency=CURRENCY,
            total=round(sum(i["price"] for i in items), 2)).model_dump(mode="json")
        turn.show("chat_cost", estimate)
        return {"title": title, "total": estimate["total"], "currency": CURRENCY,
                "note": "for the amounts used, not whole packs",
                "items": [{"name": i["ingredient"]["name"], "quantity": i["quantity"],
                           "unit": i["unit"], "price": i["price"], "estimated": i["estimated"]}
                          for i in estimate["items"]]}

    def _priced(self, value) -> list[dict]:
        """What the model asked for -> EstimateItem fields, at catalog prices where there are any."""
        wanted: dict[tuple[str, str], dict] = {}
        for item in value if isinstance(value, list) else []:
            name = text_arg(item, "name", 60).lower() if isinstance(item, dict) else ""
            if not name:
                continue
            quantity, unit, guess = item.get("quantity"), item.get("unit") or "", item.get("price_per_100g")
            if type(quantity) not in (int, float) or not 0 < quantity <= 100_000 or unit not in GRAMS:
                raise ValueError(f"{name} needs a quantity above 0 and one of these units: "
                                 f"{', '.join(u for u in GRAMS if u)}")
            line = wanted.setdefault((name, unit), {"quantity": 0, "guess": None})
            line["quantity"] += quantity
            if type(guess) in (int, float) and 0 < guess <= 1000:
                line["guess"] = guess
        if len(wanted) > MAX_ITEMS:
            raise ValueError(f"at most {MAX_ITEMS} items")
        found = self.find_prices(list(dict.fromkeys(name for name, _ in wanted))) if wanted else {}
        items = []
        for (name, unit), line in wanted.items():
            match = found.get(name) or {}
            estimated = match.get("price") is None
            price = line["guess"] if estimated else float(match["price"])
            if price is None:
                raise ValueError(f"the catalog has no price for {name}: give a price_per_100g above 0")
            items.append({
                "ingredient_id": match.get("ingredient_id"), "asked_for": name, "unit": unit,
                "quantity": line["quantity"], "price": line_price(price, line["quantity"], unit),
                "estimated": estimated,
                "ingredient": {"id": match.get("ingredient_id"), "name": match.get("name") or name,
                               **{k: match.get(k) for k in (
                                   "normalized_name", "source", "category", "media_url", "price")}}})
        return items

    # ---------------------------------------------------------------- writing
    def create(self, args: dict, turn: Turn) -> dict:
        name = text_arg(args, "name", 100)
        if not name:
            raise ValueError("a name is required")
        self._free(name, self.store.carts(turn.sub))
        items = self._priced(args.get("items"))
        cart_id = self.store.create(turn.sub, name, self._lines(items))
        return self._changed(turn, cart_id, items)

    def add(self, args: dict, turn: Turn) -> dict:
        cart = self._cart(args, turn)
        items = self._priced(args.get("items"))
        if not items:
            raise ValueError("at least one item is required")
        lines = self._lines(items)
        added = self.store.add(turn.sub, cart["id"], lines)
        result = self._changed(turn, cart["id"], items)
        there = {i["asked_for"] for i in items if i["ingredient_id"] not in added}
        return {**result, "already_in_the_cart_and_not_changed": sorted(there)} if there else result

    def rename(self, args: dict, turn: Turn) -> dict:
        cart, name = self._cart(args, turn), text_arg(args, "new_name", 100)
        if not name:
            raise ValueError("a new_name is required")
        self._free(name, [c for c in self.store.carts(turn.sub) if c["id"] != cart["id"]])
        old = cart["name"]
        if not self.store.rename(turn.sub, cart["id"], name):
            raise ValueError("there is no such cart any more")
        turn.show("chat_cart", {"cart": {**cart, "name": name}, "currency": CURRENCY})
        return {"renamed": old, "to": name}

    @staticmethod
    def _free(name: str, carts: list[dict]) -> None:
        if any(" ".join(c["name"].split()).casefold() == name.casefold() for c in carts):
            raise ValueError(f"they already have a cart called {name}: use that one, or ask for "
                             "another name")

    def delete(self, args: dict, turn: Turn) -> dict:
        cart = self._cart(args, turn)
        if not self.store.delete(turn.sub, cart["id"]):
            raise ValueError("there is no such cart any more")
        turn.show("chat_cart_deleted", {"cart": cart})
        return {"deleted": cart["name"], "items": len(cart["items"])}

    def _cart(self, args: dict, turn: Turn) -> dict:
        """The one cart that has this name. Never a guess, because it may be deleted."""
        name, carts = text_arg(args, "cart").casefold(), self.store.carts(turn.sub)
        found = [c for c in carts if " ".join(c["name"].split()).casefold() == name] \
            or [c for c in carts if name and name in c["name"].casefold()]
        if len(found) != 1:
            raise ValueError(f"{len(found)} carts match that name. Their carts are: "
                             f"{', '.join(c['name'] for c in carts) or 'none'}. Ask which one.")
        return found[0]

    def _lines(self, items: list[dict]) -> list[dict]:
        """Cart rows. A cart holds an ingredient once, so two names for one are added together."""
        lines: dict[int, dict] = {}
        for item in items:
            if item["ingredient_id"] is None:
                item["ingredient_id"] = self.store.create_ingredient(item["asked_for"])
            line = {k: item[k] for k in ("ingredient_id", "quantity", "unit", "price")}
            old = lines.get(item["ingredient_id"])
            if old:
                grams = sum(x["quantity"] * GRAMS[x["unit"]] for x in (old, line))
                line.update(quantity=round(grams, 1), unit="g", price=round(old["price"] + line["price"], 2))
            lines[item["ingredient_id"]] = line
        return list(lines.values())

    def _changed(self, turn: Turn, cart_id: int, items: list[dict]) -> dict:
        cart = next(c for c in self.store.carts(turn.sub) if c["id"] == cart_id)
        turn.show("chat_cart", {"cart": cart, "currency": CURRENCY})
        result = {"saved": True, "currency": CURRENCY, "cart": self._brief(cart),
                  "prices_you_estimated": [i["asked_for"] for i in items if i["estimated"]]}
        risky = matches([i["asked_for"] for i in items], resolve(turn.allergies)[1])
        return {**result, "allergen_warning": risky} if risky else result
