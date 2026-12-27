from typing import Literal
from pydantic import BaseModel, Field

from schemas.food import DietaryData, IngredientInput, NutritionData, StepData


GenerateField = Literal[
    "steps",
    "dietary",
    "ingredients",
    "nutrition",
    "description",
    "all",
]


GenerateFeedbackReason = Literal["wrong_dish", "inaccurate", "incomplete", "unsafe", "other"]


class GenerateResponse(BaseModel):
    generation_id: str
    description: str
    steps: list[StepData]
    dietary: DietaryData
    ingredients: list[IngredientInput]
    nutrition: NutritionData


class GenerateRequest(BaseModel):
    m: str | None = Field(default=None, description="MediaURL")
    n: str | None = Field(default=None, description="Name")
    q: GenerateField = Field(default="all", description="Data")


class GenerateFeedbackRequest(BaseModel):
    generation_id: str = Field(min_length=32, max_length=32)
    field: GenerateField = "all"   # the part of the recipe being rated
    rating: Literal[-1, 1]
    reason: GenerateFeedbackReason | None = None   # only kept for -1
