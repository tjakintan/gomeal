"""Decide which diets the recipe suits. A label is a promise, so doubt means false."""
from __future__ import annotations

from agents.context.base import FieldGenerator, parse_json
from schemas import DietaryData, RecipeContext


class DietaryGenerator(FieldGenerator):
    FIELD = "dietary"
    INSTRUCTIONS = """
Decide which diets this recipe suits. People with allergies rely on the answer.

- Check every ingredient, including what is inside sauces, stock, pasta and bread.
- Use true only if every ingredient clearly fits. If you are unsure, use false.
- vegetarian: no meat, poultry, fish, seafood, gelatin or meat stock.
- vegan: vegetarian, and no dairy, egg or honey.
- gluten_free: no wheat, barley, rye, ordinary pasta, bread, flour or soy sauce.
- dairy_free: no milk, butter, cream, cheese or yogurt.
- nut_free: no peanuts, tree nuts or nut products.
- keto: at most about 10 g net carbs per serving.
- pescatarian: no meat or poultry. Fish and seafood are fine.
- halal: no pork, alcohol, or meat of unknown slaughter.
- kosher: no pork or shellfish, no meat with dairy, no meat of unknown slaughter.
- other: one short note on common allergens in it, such as "Contains egg and fish.", or "".

{"vegetarian": false, "vegan": false, "gluten_free": false, "dairy_free": false,
 "nut_free": false, "keto": false, "pescatarian": false, "halal": false,
 "kosher": false, "other": ""}
"""

    def parse(self, reply: str, context: RecipeContext) -> DietaryData:
        data = DietaryData.model_validate(parse_json(reply))
        # Keep the labels consistent with each other.
        data.vegan = data.vegan and data.vegetarian and data.dairy_free
        data.pescatarian = data.pescatarian or data.vegetarian
        return data
