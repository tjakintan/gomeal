
from typing import Optional, Union, Literal
from pydantic import BaseModel


# Units
Unit = Literal[
    "", "whole", "piece", "g", "kg", "oz", "lb", "ml", "l"
]


# Ingredient
class Ingredient(BaseModel):
    id: Optional[int] = None  # None: not in the ingredient catalog
    name: str
    normalized_name: Optional[str] = None
    source: Optional[str] = None
    category: Optional[str] = None
    media_url: Optional[str] = None
    price: Optional[float] = None


class IngredientInput(Ingredient):
    quantity: Optional[Union[float, str]] = None
    unit: Optional[Unit] = None


# Steps
class StepTimer(BaseModel):
    hours: Optional[int] = None
    minutes: Optional[int] = None
    seconds: Optional[int] = None


class StepData(BaseModel):
    id: str
    step_number: int
    description: str
    timer: Optional[StepTimer] = None
    image_url: str = ""
    upload_url: str = ""


# Dietary
class DietaryData(BaseModel):
    other: str = ""
    vegetarian: bool = False
    vegan: bool = False
    gluten_free: bool = False
    dairy_free: bool = False
    nut_free: bool = False
    keto: bool = False
    halal: bool = False
    pescatarian: bool = False
    kosher: bool = False


# Nutrition
class PerServingNutrition(BaseModel):
    calories: float
    protein_g: float
    carbs_g: float
    sugar_g: float
    fat_g: float
    saturated_fat_g: float
    fiber_g: float
    cholesterol_mg: float
    sodium_mg: float


class NutritionData(BaseModel):
    servings: int
    per_serving: PerServingNutrition


