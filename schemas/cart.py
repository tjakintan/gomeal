"""The app's cart types (backend: types/cart.types.ts)."""
from typing import Optional

from pydantic import BaseModel, Field

from schemas.food import Ingredient


class CartItem(BaseModel):
    id: int
    quantity: float
    unit: str
    checked: bool
    price: Optional[float] = None  # of the whole line
    ingredient: Optional[Ingredient] = None


class Cart(BaseModel):
    id: int
    name: str
    num_ingredients: int
    items: list[CartItem] = Field(default_factory=list)


class EstimateItem(BaseModel):
    """A line the app can add to a cart: ingredient_id, quantity and unit are what that needs."""
    ingredient_id: Optional[int] = None  # None: not in the catalog
    asked_for: str
    quantity: float
    unit: str
    price: float                   # of the whole line, as the cart would price it
    estimated: bool                # True: the catalog has no price, so the model guessed it
    ingredient: Ingredient


class CostEstimate(BaseModel):
    title: str
    items: list[EstimateItem]
    total: float
    currency: str
