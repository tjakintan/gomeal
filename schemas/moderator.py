"""Moderation types. Keep in step with the worker's src/types/chefnex.py."""
from typing import Literal

from pydantic import BaseModel, Field, StrictBool

Flag = Literal["nudity", "sexual_content", "minor_safety", "graphic_violence",
               "hate_symbol", "drugs", "weapons", "self_harm", "offensive_gesture"]


class PostImageContext(BaseModel):
    title: str = ""
    ingredients: str = ""


class PostImageRequest(BaseModel):
    image: str = Field(max_length=3_000_000)   # URL or S3 key
    context: PostImageContext = Field(default_factory=PostImageContext)


class PostImageResponse(BaseModel):
    flags: list[Flag]
    relevant: StrictBool
    confidence: float = Field(ge=0, le=1)
