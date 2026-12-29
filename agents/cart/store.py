from __future__ import annotations

from psycopg2.extras import Json

from agents.context.store import Store
from schemas import Cart


class CartStore(Store):
    def carts(self, sub: str) -> list[dict]:
        """The app's Cart type. A cart is itself a user_cart row, which its items point to."""
        rows = self._run(
            """SELECT c.id AS cart_id, c.name AS cart_name, i.id AS item_id, i.quantity, i.unit,
                      i.checked, i.price, g.id AS ingredient_id, g.name, g.normalized_name,
                      g.source, g.category, g.media_url, g.price AS base_price
               FROM user_cart c
               LEFT JOIN user_cart i ON i.cart_id = c.id AND i.user_sub = c.user_sub
                                    AND i.ingredient_id IS NOT NULL
               LEFT JOIN ingredient g ON g.id = i.ingredient_id
               WHERE c.user_sub = %s AND c.cart_id IS NULL AND c.ingredient_id IS NULL
               ORDER BY c.id DESC, i.id LIMIT 300""", (sub,))
        carts: dict[int, dict] = {}
        for r in rows:
            cart = carts.setdefault(r["cart_id"], {
                "id": r["cart_id"], "name": r["cart_name"] or "", "items": []})
            if r["item_id"] is None:  # an empty cart
                continue
            cart["items"].append({
                "id": r["item_id"], "quantity": r["quantity"] or 0, "unit": r["unit"] or "",
                "checked": bool(r["checked"]), "price": r["price"],
                "ingredient": None if r["name"] is None else {
                    "id": r["ingredient_id"], "price": r["base_price"], **{k: r[k] for k in (
                        "name", "normalized_name", "source", "category", "media_url")}}})
        return [Cart(num_ingredients=len(c["items"]), **c).model_dump(mode="json")
                for c in carts.values()]

    # The writes below do what the backend's cart.ts and ingredient.ts do for the app.
    def create_ingredient(self, name: str) -> int:
        """For a cart item the catalog lacks. It gets no price: the catalog is everyone's, and
        the price at hand is one chat's guess."""
        normalized = name.lower().removesuffix("s")
        return self._run(
            """INSERT INTO ingredient (source, name, normalized_name)
               VALUES ('chefnex', %s, %s)
               ON CONFLICT (source, lower(name)) DO UPDATE SET updated_at = now()
               RETURNING id""", (name[:1].upper() + name[1:], normalized))[0]["id"]

    def create(self, sub: str, name: str, items: list[dict]) -> int:
        """One statement, so there is never a cart with half its items."""
        return self._run(
            """WITH cart AS (
                 INSERT INTO user_cart (user_sub, name) VALUES (%(sub)s, %(name)s) RETURNING id
               ), added AS (
                 INSERT INTO user_cart (user_sub, cart_id, ingredient_id, quantity, unit, price)
                 SELECT %(sub)s, cart.id, x.ingredient_id, x.quantity, x.unit, x.price
                 FROM cart, jsonb_to_recordset(%(items)s) AS x(
                   ingredient_id bigint, quantity numeric, unit text, price numeric))
               SELECT id FROM cart""", {"sub": sub, "name": name, "items": Json(items)})[0]["id"]

    def add(self, sub: str, cart_id: int, items: list[dict]) -> set[int]:
        """The ingredient ids that were added. One that is in the cart already is left as it is."""
        return {r["ingredient_id"] for r in self._run(
            """INSERT INTO user_cart (user_sub, cart_id, ingredient_id, quantity, unit, price)
               SELECT c.user_sub, c.id, x.ingredient_id, x.quantity, x.unit, x.price
               FROM user_cart c, jsonb_to_recordset(%(items)s) AS x(
                 ingredient_id bigint, quantity numeric, unit text, price numeric)
               WHERE c.id = %(id)s AND c.user_sub = %(sub)s
                 AND c.cart_id IS NULL AND c.ingredient_id IS NULL
               ON CONFLICT (user_sub, cart_id, ingredient_id) WHERE ingredient_id IS NOT NULL
               DO NOTHING RETURNING ingredient_id""", {"sub": sub, "id": cart_id, "items": Json(items)})}

    def rename(self, sub: str, cart_id: int, name: str) -> bool:
        return bool(self._run(
            """UPDATE user_cart SET name = %s, updated_at = now() WHERE id = %s AND user_sub = %s
                 AND cart_id IS NULL AND ingredient_id IS NULL RETURNING id""", (name, cart_id, sub)))

    def delete(self, sub: str, cart_id: int) -> bool:
        """The items go with the cart (ON DELETE CASCADE)."""
        return bool(self._run(
            """DELETE FROM user_cart WHERE id = %s AND user_sub = %s
                 AND cart_id IS NULL AND ingredient_id IS NULL RETURNING id""", (cart_id, sub)))
