from pydantic import BaseModel, Field


class RecipeContext(BaseModel):
    """What Qwen worked out about the input. Every generator reads this, never the media."""
    dish_name: str                        # empty when no dish could be identified
    summary: str = ""                     # one sentence: what the dish is, looks like, its cuisine
    ingredients: list[str] = Field(default_factory=list)    # hypothesis, not confirmed
    cooking_method: str = ""
    servings: int = Field(default=4, ge=1, le=50)
    constraints: list[str] = Field(default_factory=list)    # e.g. "vegan", from the name or media
    uncertainties: list[str] = Field(default_factory=list)  # what could not be determined
