"""Estimate the recipe's nutrition per serving."""
from __future__ import annotations

from agents.context.base import FieldGenerator, parse_json
from schemas import NutritionData, PerServingNutrition, RecipeContext


class NutritionGenerator(FieldGenerator):
    FIELD = "nutrition"
    INSTRUCTIONS = """
Estimate the nutrition of ONE serving of this recipe. The context says how many it serves.

- Think of normal amounts of every ingredient, including oil, butter and salt.
- Calories should be close to 4 x protein + 4 x carbs + 9 x fat.
- Sugar is part of carbs, and saturated fat is part of fat.
- Plain numbers only, without units. Replace every 0 below with your estimate.

{"calories": 0, "protein_g": 0, "carbs_g": 0, "sugar_g": 0, "fat_g": 0,
 "saturated_fat_g": 0, "fiber_g": 0, "cholesterol_mg": 0, "sodium_mg": 0}
"""

    def parse(self, reply: str, context: RecipeContext) -> NutritionData:
        data = PerServingNutrition.model_validate(parse_json(reply))
        if any(value < 0 for value in data.model_dump().values()):
            raise ValueError("nutrition values cannot be negative")
        if data.sugar_g > data.carbs_g:
            raise ValueError("sugar_g cannot be more than carbs_g")
        if data.saturated_fat_g > data.fat_g:
            raise ValueError("saturated_fat_g cannot be more than fat_g")
        energy = 4 * data.protein_g + 4 * data.carbs_g + 9 * data.fat_g
        if not data.calories and not energy:
            raise ValueError("the estimates are all 0")
        # Too few calories for the macros is an arithmetic slip. Too many can be alcohol.
        if data.calories < 0.85 * energy:
            data.calories = round(energy)
        return NutritionData(servings=context.servings, per_serving=data)
