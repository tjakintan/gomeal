"""The app's feed types (backend: types/feed.types.ts, media.types.ts, profile.types.ts)."""
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field

from schemas.food import DietaryData, IngredientInput, NutritionData, StepData

FeedScope = Literal[
    "dessert", "soup", "appetizer", "high_protein", "quick", "breakfast", "lunch", "dinner",
    "vegetarian", "vegan", "low_carb", "healthy", "meal_prep", "comfort_food", "family_friendly",
    "budget", "high_fiber"]
FeedAction = Literal["post_love", "post_cook", "post_star", "post_share", "post_view"]


class VideoRendition(BaseModel):
    quality: str
    url: str


class Video(BaseModel):
    status: Literal["processing", "ready", "failed"]
    renditions: list[VideoRendition] = Field(default_factory=list)
    poster_url: Optional[str] = None


class DishInfo(BaseModel):
    dish_media_file: None = None
    dish_media_url: str = ""
    dish_media_type: Optional[Literal["image", "video"]] = None
    dish_media_duration: Optional[int] = None
    dish_video: Optional[Video] = None
    dish_name: str
    dish_description: str = ""
    dish_difficulty: str = ""


class FeedActionCounts(BaseModel):
    post_love: int = 0
    post_cook: int = 0
    post_star: int = 0
    post_share: int = 0
    post_view: int = 0


class FeedCard(BaseModel):
    post_id: int
    firstName: str = ""
    lastName: Optional[str] = None
    user_sub: str
    info: DishInfo
    dietary: DietaryData
    num_ingredients: int = 0
    profile_name: str = ""
    profile_image_url: Optional[str] = None
    level: int = 1
    xp: float = 0
    badge: int = 1
    avatar: Optional[dict[str, Any]] = None
    user_actions: list[FeedAction] = Field(default_factory=list)
    action_counts: FeedActionCounts = Field(default_factory=FeedActionCounts)
    tag_color: Optional[str] = None
    category: Optional[FeedScope] = None
    ai_tags: list[str] = Field(default_factory=list)     # the parts that were generated with AI


class FullPost(FeedCard):
    # As stored: old posts hold shapes that the strict types would refuse.
    ingredients: list[IngredientInput | dict] = Field(default_factory=list)
    steps: list[StepData | dict] = Field(default_factory=list)
    nutrition: list[NutritionData] = Field(default_factory=list)


class LeaderboardEntry(BaseModel):
    sub: str
    rank: int
    avatar: Optional[dict[str, Any]] = None
    first_name: Optional[str] = None
    last_name: Optional[str] = None
    profile_name: Optional[str] = None
    xp: float
    level: int
    badge: int
    bread: float
    tag_color: Optional[str] = None
