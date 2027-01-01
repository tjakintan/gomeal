from __future__ import annotations

from datetime import date

from psycopg2.extras import Json

from agents.context.store import VISIBLE_POST, Store

MEALS = ("breakfast", "lunch", "dinner")

PLAN = f"""
SELECT d.id AS day_id, d.plan_date::text AS plan_date, d.note AS day_note,
       s.id AS slot_id, s.meal_type, s.note,
       p.id AS post_id, p.user_sub AS post_sub, p.dish_name, p.image_url, p.media_type, p.difficulty,
       CASE WHEN jsonb_typeof(p.ingredients) = 'array' THEN jsonb_array_length(p.ingredients)
            ELSE 0 END AS post_ingredients,
       c.id AS cart_id, c.name AS cart_name,
       (SELECT count(*)::int FROM user_cart i WHERE i.cart_id = c.id AND i.user_sub = c.user_sub
          AND i.ingredient_id IS NOT NULL) AS cart_ingredients
FROM meal_plan_day d
LEFT JOIN meal_plan_slot s ON s.meal_plan_day_id = d.id
LEFT JOIN meal_plan_attachment ap ON ap.meal_plan_slot_id = s.id AND ap.attachment_type = 'post'
LEFT JOIN post p ON p.id = ap.post_id AND {VISIBLE_POST}
LEFT JOIN meal_plan_attachment ac ON ac.meal_plan_slot_id = s.id AND ac.attachment_type = 'cart'
LEFT JOIN user_cart c ON c.id = ac.cart_id AND c.user_sub = %(sub)s
                     AND c.cart_id IS NULL AND c.ingredient_id IS NULL
WHERE d.user_sub = %(sub)s AND d.plan_date = ANY(%(dates)s::date[])
ORDER BY d.plan_date, array_position(ARRAY['breakfast', 'lunch', 'dinner'], s.meal_type::text)"""

# One statement, so there is never half a day. A field that is null is left as it was.
SAVE = """
WITH wanted AS (
  SELECT * FROM jsonb_to_recordset(%(meals)s) AS x(
    date date, meal text, post_id int, cart_id bigint, note text)
), day AS (
  INSERT INTO meal_plan_day (user_sub, plan_date) SELECT DISTINCT %(sub)s, date FROM wanted
  ON CONFLICT (user_sub, plan_date) DO UPDATE SET updated_at = now()
  RETURNING id, plan_date
), slot AS (
  INSERT INTO meal_plan_slot (meal_plan_day_id, meal_type, note)
  SELECT day.id, w.meal, w.note FROM wanted w JOIN day ON day.plan_date = w.date
  ON CONFLICT (meal_plan_day_id, meal_type) DO UPDATE
    SET note = COALESCE(EXCLUDED.note, meal_plan_slot.note), updated_at = now()
  RETURNING id, meal_plan_day_id, meal_type
)
INSERT INTO meal_plan_attachment (meal_plan_slot_id, attachment_type, post_id, cart_id)
SELECT slot.id, a.kind, a.post_id, a.cart_id
FROM wanted w
JOIN day ON day.plan_date = w.date
JOIN slot ON slot.meal_plan_day_id = day.id AND slot.meal_type = w.meal
CROSS JOIN LATERAL (VALUES ('post', w.post_id, NULL::bigint), ('cart', NULL::int, w.cart_id))
  AS a(kind, post_id, cart_id)
WHERE a.post_id IS NOT NULL OR a.cart_id IS NOT NULL
ON CONFLICT (meal_plan_slot_id, attachment_type) DO UPDATE
  SET post_id = EXCLUDED.post_id, cart_id = EXCLUDED.cart_id"""

SLOT = """(SELECT s.id FROM meal_plan_slot s JOIN meal_plan_day d ON d.id = s.meal_plan_day_id
  WHERE d.user_sub = %(sub)s AND d.plan_date = %(date)s::date AND s.meal_type = %(meal)s)"""


class MealPlanStore(Store):
    def timezone(self, sub: str) -> str | None:
        """The app sends it to the backend each time it opens."""
        rows = self._run("SELECT timezone FROM user_streaks WHERE user_sub = %s", (sub,))
        return rows[0]["timezone"] if rows else None

    def plan(self, sub: str, dates: list[date]) -> list[dict]:
        """The app's MealPlanDay type. Days without a plan are left out."""
        days: dict[str, dict] = {}
        for r in self._run(PLAN, {"sub": sub, "dates": [d.isoformat() for d in dates]}):
            day = days.setdefault(r["plan_date"], {
                "id": r["day_id"], "date": r["plan_date"], "note": r["day_note"], "slots": []})
            if r["slot_id"] is None:
                continue
            day["slots"].append({
                "id": r["slot_id"], "meal_type": r["meal_type"], "note": r["note"],
                "post": None if r["post_id"] is None else {
                    "post_id": r["post_id"], "user_sub": r["post_sub"], "dish_name": r["dish_name"] or "",
                    "dish_media_url": r["image_url"] or "", "dish_media_type": r["media_type"],
                    "dish_difficulty": r["difficulty"] or "", "num_ingredients": r["post_ingredients"]},
                "cart": None if r["cart_id"] is None else {
                    "cart_id": r["cart_id"], "name": r["cart_name"] or "",
                    "num_ingredients": r["cart_ingredients"]}})
        return list(days.values())

    def save(self, sub: str, meals: list[dict]) -> None:
        """meals: date and meal, each once, with a post_id, cart_id and note, or None to leave it."""
        self._run(SAVE, {"sub": sub, "meals": Json([
            {**m, "date": m["date"].isoformat()} for m in meals])})

    def remove(self, sub: str, day: date, meal: str, what: str) -> None:
        args = {"sub": sub, "date": day.isoformat(), "meal": meal, "what": what}
        if what == "everything":
            self._run(f"DELETE FROM meal_plan_slot WHERE id = {SLOT}", args)
        elif what == "note":
            self._run(f"UPDATE meal_plan_slot SET note = NULL, updated_at = now() WHERE id = {SLOT}", args)
        else:
            self._run(f"DELETE FROM meal_plan_attachment WHERE meal_plan_slot_id = {SLOT} "
                      "AND attachment_type = %(what)s", args)

    def ingredients(self, ids: list[int]) -> dict[int, float | None]:
        """Catalog id -> price for 100 g. What is not in the catalog any more is left out."""
        return {r["id"]: r["price"] for r in self._run(
            "SELECT id, price FROM ingredient WHERE id = ANY(%s::bigint[])", (ids,))}
