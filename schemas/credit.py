"""The app's reward types (backend: types/reward.types.ts, streak.types.ts)."""
from typing import Optional

from pydantic import BaseModel, Field


class Reward(BaseModel):
    xp: int
    bread: int


class StreakRewardGranted(Reward):
    milestone: int


class PostReward(BaseModel):
    """RewardPopup, plus the post it was for."""
    post_id: int
    dish_name: str
    credited_at: str
    xpDelta: int
    breadDelta: int
    milestone: Optional[int] = None
    reward: Optional[StreakRewardGranted] = None


class Streak(BaseModel):
    current_streak: int = 0
    longest_streak: int = 0
    total_active_days: int = 0
    completed_today: bool = False
    next_milestone: Optional[int] = None
    next_reward: Optional[Reward] = None


class Credits(BaseModel):
    xp: float
    bread: float
    level: int
    badge: int
    xp_to_next_level: float
    streak: Streak
    recent_posts: list[PostReward] = Field(default_factory=list)
    posts_in_review: int = 0
