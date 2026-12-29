"""Write the recipe's ingredient list, matched against the ingredient catalog."""
from __future__ import annotations

import re
from typing import Any, get_args

from pydantic import BaseModel, Field, field_validator

from agents.context.base import FieldGenerator, PoorReply, parse_json
from schemas import IngredientInput, RecipeContext, Unit

UNITS = set(get_args(Unit))

# How similar a catalog name must be when it is not an exact match. Measured on the
# real catalog: right matches start at 0.876 ("boneless chicken breast"), while wrong
# ones reach 0.864 ("pasta" -> Spaghetti, "tomato paste" -> Shrimp Paste, "oat milk" -> Milk).
MIN_CONFIDENCE = 0.87

# Units the app does not have, converted to ml.
TO_ML = {"tsp": 5, "teaspoon": 5, "tbsp": 15, "tablespoon": 15, "cup": 240}


class _Draft(BaseModel):
    name: str = Field(min_length=1)
    quantity: float | None = Field(default=None, ge=0)
    unit: str | None = None

    @field_validator("quantity", mode="before")
    @classmethod
    def _read_text(cls, value: Any) -> Any:
        """Models also write "400", "1/2" and "1 1/2". Other text means no amount."""
        if not isinstance(value, str):
            return value
        match = re.fullmatch(r"(?:(\d+)\s+)?(\d+)/([1-9]\d*)", value.strip())
        if match:
            return int(match[1] or 0) + int(match[2]) / int(match[3])
        return value if re.fullmatch(r"\d+(\.\d+)?", value.strip()) else None


class _Drafts(BaseModel):
    ingredients: list[_Draft] = Field(min_length=1, max_length=30)


class IngredientGenerator(FieldGenerator):
    FIELD = "ingredients"
    INSTRUCTIONS = """
Write the ingredient list of this recipe, with amounts for all the servings together.

- List every ingredient in the context, by the same name. Add one only if the dish cannot be made without it.
- Name: short and common, without amounts or preparation.
- Quantity: a number. The context has no amounts, so decide them yourself, as a cook would.
  Use null only for a seasoning in the context that is added to taste.
- Unit: one of "whole", "piece", "g", "kg", "oz", "lb", "ml", "l", or "" when quantity is null.
- No duplicates and no equipment.

{"ingredients": [{"name": "<ingredient>", "quantity": <number or null>, "unit": "<unit>"}]}
"""

    def __init__(self, llm, extractor) -> None:
        super().__init__(llm)
        self.extractor = extractor  # IngredientExtractor, for the catalog lookup

    def parse(self, reply: str, context: RecipeContext) -> list[IngredientInput]:
        drafts = _Drafts.model_validate(parse_json(reply)).ingredients
        # Models like to add salt and pepper "to taste", even to a fruit parfait.
        extras = _left_out([d.name for d in drafts if d.quantity is None], context.ingredients)
        if context.ingredients:
            drafts = [d for d in drafts if d.quantity is not None or d.name not in extras]
        names = [draft.name.strip().lower() for draft in drafts]
        left_out = _left_out(context.ingredients, names)
        if len(left_out) > len(context.ingredients) / 2:
            # A list for some other dish. If the retry is no better, the context's own
            # ingredients without amounts beat wrong ones.
            raise PoorReply(
                f"the list must be for {context.dish_name}, and lacks: {', '.join(left_out)}",
                self._resolve([_Draft(name=name) for name in context.ingredients if name.strip()]))
        ingredients = self._resolve(drafts)
        missing = [name for draft, name in zip(drafts, names) if draft.quantity is None]
        if len(missing) > len(drafts) / 2:
            raise PoorReply(f"these need a quantity and a unit: {', '.join(missing)}", ingredients)
        return ingredients

    def _resolve(self, drafts: list[_Draft]) -> list[IngredientInput]:
        """Look the drafts up in the catalog."""
        names = [draft.name.strip().lower() for draft in drafts]
        matches = self.extractor.extract_components(names)
        return [
            self._build(draft, name, self._trusted((matches.get(name) or {}).get("match")))
            for draft, name in zip(drafts, names)]

    @staticmethod
    def _trusted(match: dict | None) -> dict:
        """The match, or {} when it is too loose. Then the model's own name is kept."""
        if match and (match["match_type"] == "exact" or match["confidence"] >= MIN_CONFIDENCE):
            return match
        return {}

    @staticmethod
    def _build(draft: _Draft, name: str, match: dict) -> IngredientInput:
        quantity, unit = _to_app_unit(draft.quantity, draft.unit)
        return IngredientInput(
            id=match.get("ingredient_id"),  # None when it is not in the catalog
            name=match.get("name") or name,
            normalized_name=match.get("normalized_name"),
            source=match.get("source"),
            category=match.get("category"),
            media_url=match.get("media_url"),
            price=match.get("price"),
            quantity=quantity,
            unit=unit)


def _left_out(expected: list[str], names: list[str]) -> list[str]:
    """The expected ingredients that share no word with any of the names."""
    def words(text: str) -> set[str]:
        # Cutting plural endings is enough: berry/berries, tomato/tomatoes, egg/eggs.
        return {re.sub(r"(ies|es|s|y|e)$", "", w) for w in re.findall(r"\w+", text.lower())}

    present = set().union(*(words(name) for name in names))
    return [name for name in expected if not words(name) & present]


def _to_app_unit(quantity: float | None, unit: str | None) -> tuple[float | str | None, str]:
    unit = (unit or "").strip().lower().rstrip(".")
    if quantity is None:
        return None, ""
    if unit in UNITS:
        return quantity, unit
    singular = unit.removesuffix("s")
    if singular in UNITS:
        return quantity, singular
    if singular in TO_ML:
        return round(quantity * TO_ML[singular], 1), "ml"
    return f"{quantity:g} {unit}", ""  # e.g. "2 cloves"
