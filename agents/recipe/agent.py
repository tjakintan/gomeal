"""Writes a complete new recipe, and refuses to show one that may hold an allergen."""
from __future__ import annotations

from typing import Any, Callable

from psycopg2.extras import Json

from agents.context.agent import ALLERGIES, DIETS, Action, Agent, Turn, plain, strings, text_arg
from agents.context.allergens import matches, resolve
from agents.context.store import Store


def to_row(dish: str, fields: dict[str, Any]) -> dict[str, Any]:
    """RecipeGenerator output -> the shape of public.post and ai_recipes."""
    fields = {k: plain(v) for k, v in fields.items()}
    per = fields["nutrition"].get("per_serving") or {}
    nutrition = {"servings": fields["nutrition"].get("servings"),
                 "calories_per_serving": per.get("calories")}
    for key in ("protein_g", "carbs_g", "sugar_g", "fat_g", "saturated_fat_g", "fiber_g",
                "cholesterol_mg", "sodium_mg"):
        nutrition[key] = per.get(key)
    dietary = {key: bool(fields["dietary"].get(key)) for key in DIETS}
    dietary["other"] = fields["dietary"].get("other") or ""
    names = [i.get("name") or "" for i in fields["ingredients"]]
    for flag, allergy in (("nut_free", "nuts"), ("dairy_free", "milk"), ("gluten_free", "gluten")):
        if matches(names, resolve([allergy])[1]):
            dietary[flag] = False  # the ingredients win over the model's opinion
    size = len(fields["steps"])
    return {"dish_name": dish, "description": fields["description"],
            "difficulty": "Easy" if size <= 6 else "Medium" if size <= 9 else "Hard",
            "ingredients": fields["ingredients"], "steps": fields["steps"],
            "nutrition": nutrition, "dietary": dietary}


class RecipeStore(Store):
    def add_recipe(self, sub: str, message_id: str, r: dict) -> str:
        return self._run(
            """INSERT INTO ai_recipes (user_sub, message_id, dish_name, description, difficulty,
                                       ingredients, steps, nutrition, dietary)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id::text""",
            (sub, message_id, r["dish_name"][:255], r["description"], r["difficulty"],
             Json(r["ingredients"]), Json(r["steps"]), Json(r["nutrition"]),
             Json(r["dietary"])))[0]["id"]


class RecipeAgent(Agent):
    NAME = "recipe"

    def __init__(self, store, write_recipe: Callable[[str], tuple[str, dict[str, Any]]]) -> None:
        """write_recipe: request -> (dish name, recipe fields)."""
        self.store, self.write_recipe = store, write_recipe

    def actions(self) -> list[Action]:
        return [Action("generate_recipe", "Write a complete new recipe. Takes a while, so call it once.",
                       self.generate, {
            "dish": {"type": "string", "description": "Short dish name"},
            "constraints": {"type": "array", "items": {"type": "string"},
                            "description": "Such as vegan, under 30 minutes, 2 servings"},
            "allergies": ALLERGIES}, ["dish"])]

    def generate(self, args: dict, turn: Turn) -> dict:
        dish = text_arg(args, "dish")
        if not dish:
            raise ValueError("dish is required")
        _, terms = turn.add_allergies(strings(args.get("allergies")))
        if any(card.event == "chat_recipe" for card in turn.cards):
            raise ValueError("Only one recipe per message.")
        limits = strings(args.get("constraints")) + [f"no {a}" for a in turn.allergies]
        request = (f"{dish} ({', '.join(limits)})" if limits else dish)[:200]
        name, fields = self.write_recipe(request)
        row = to_row(dish or name, fields)
        texts = [row["dish_name"], row["description"],
                 *(i.get("name") or "" for i in row["ingredients"]),
                 *(s.get("description") or "" for s in row["steps"])]
        found = matches(texts, terms)
        if found:
            raise ValueError(f"The recipe was thrown away: it may contain {', '.join(found[:5])}. "
                             "Try a dish that does not normally use that, or tell the user.")
        turn.show("chat_recipe", {"ai_generated": True, **row},
                  save=lambda message_id: {"id": self.store.add_recipe(turn.sub, message_id, row)})
        return {"shown_as_card": True, "dish_name": row["dish_name"],
                "difficulty": row["difficulty"], "steps": len(row["steps"]),
                "ingredients": [{"name": i.get("name"), "quantity": i.get("quantity"),
                                 "unit": i.get("unit")} for i in row["ingredients"]]}
