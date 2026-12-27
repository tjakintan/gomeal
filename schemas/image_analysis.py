from typing import Any, Literal, get_args

from pydantic import BaseModel, field_validator


ImageFeedbackReason = Literal[
    "wrong_item",
    "wrong_box",
    "wrong_ingredients",
    "missing_item",
    "other",
]


class ImageFeedbackRequest(BaseModel):
    """What the app sends with the "feedback" socket event."""
    frame_id: str
    item_id: int | None = None   # None: the feedback is about a missing item
    rating: Literal[-1, 1]
    reason: ImageFeedbackReason | None = None   # only kept for -1

    @field_validator("rating", mode="before")
    @classmethod
    def _rating_as_text(cls, value: Any) -> Any:
        return int(value) if value in ("1", "-1") else value

    @field_validator("reason", mode="before")
    @classmethod
    def _ignore_unknown_reason(cls, value: Any) -> Any:
        """The vote still counts when an app version sends a reason we do not know."""
        return value if value in get_args(ImageFeedbackReason) else None
