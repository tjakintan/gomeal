"""Write the recipe's cooking steps."""
from __future__ import annotations

import re
import uuid
from typing import Any

from pydantic import BaseModel, Field, model_validator

from agents.context.base import FieldGenerator, PoorReply, parse_json
from schemas import RecipeContext, StepData, StepTimer


class _Timer(BaseModel):
    hours: int | None = Field(default=None, ge=0)
    minutes: int | None = Field(default=None, ge=0)
    seconds: int | None = Field(default=None, ge=0)


class _Draft(BaseModel):
    description: str = Field(min_length=1)
    timer: _Timer | None = None

    @model_validator(mode="before")
    @classmethod
    def _accept_plain_text(cls, value: Any) -> Any:
        """The model sometimes lists the steps as plain strings."""
        return {"description": value} if isinstance(value, str) else value


class _Drafts(BaseModel):
    steps: list[_Draft] = Field(min_length=1, max_length=20)


MIN_STEPS = 3

# The model sometimes writes the timer into the text: 'Bake for 20 minutes, timer: {...}.'
_TIMER_IN_TEXT = re.compile(r"[\s.,;(]*\"?timer\"?\s*:\s*(?:\{[^}]*\}?|null)[\s).]*", re.I)

# "20 minutes", "8-10 min", "1 hour and 30 minutes". A range counts as its shorter time.
_DURATION = re.compile(
    r"(?<![\d/.])(\d+)(?:\s*(?:-|–|to)\s*\d+)?[\s-]*(hour|hr|minute|min|second|sec)s?\b"
    r"(?:\s*(?:and\s*)?(\d+)\s*(minute|min|second|sec)s?\b)?", re.I)
_REPEATED = re.compile(r"\b(every|per side|each side|on both sides)\b", re.I)
_SECONDS = {"h": 3600, "m": 60, "s": 1}


def _seconds_in(text: str) -> int:
    """The time a step's text gives, or 0 when there is none or it is not one clear time."""
    found = _DURATION.findall(text)
    if len(found) != 1 or _REPEATED.search(text):
        return 0
    amount, unit, extra, extra_unit = found[0]
    total = int(amount) * _SECONDS[unit[0].lower()]
    return total + int(extra) * _SECONDS[extra_unit[0].lower()] if extra else total


class StepsGenerator(FieldGenerator):
    FIELD = "steps"
    INSTRUCTIONS = """
Write the cooking steps of this recipe, in order, from preparation to serving.

- 4 to 10 steps. One or two short sentences each, starting with a verb.
- Use only the ingredients in the context, and its cooking method. Use every one of them, and
  bring everything that was cooked separately together before serving.
- Give heat levels or temperatures, and safe internal temperatures for meat and fish.
- Do not number the steps. Never write the word "timer" or any JSON inside a description.
- When a step cooks, bakes, chills or rests something, say for how long in the description,
  and put the same time in "timer". For any other step "timer" is null.

{"steps": [{"description": "<what to do>", "timer": null},
           {"description": "<what to do, at what heat and for how long>",
            "timer": {"hours": <number>, "minutes": <number>, "seconds": <number>}}]}
"""

    def parse(self, reply: str, context: RecipeContext) -> list[StepData]:
        drafts = _Drafts.model_validate(parse_json(reply)).steps
        for draft in drafts:
            draft.description = self._clean(draft.description)
        steps = [
            StepData(
                id=uuid.uuid4().hex,
                step_number=number,
                description=draft.description,
                timer=self._timer(draft))
            for number, draft in enumerate(drafts, start=1)]
        if len(steps) < MIN_STEPS:
            raise PoorReply("the steps do not cover the whole recipe, up to serving", steps)
        return steps

    @staticmethod
    def _clean(text: str) -> str:
        """Remove a timer written into the text. The time itself is in the sentence before it."""
        text = _TIMER_IN_TEXT.sub(". ", text).strip()
        if not text.strip(".") or text.startswith("<"):
            raise ValueError("a step has no description")
        return text

    @staticmethod
    def _timer(draft: _Draft) -> StepTimer | None:
        """The model's timer, or else the time in the text. 90 minutes becomes 1 h 30 min."""
        timer = draft.timer or _Timer()
        total = (timer.hours or 0) * 3600 + (timer.minutes or 0) * 60 + (timer.seconds or 0)
        total = total or _seconds_in(draft.description)
        if total == 0:
            return None
        return StepTimer(hours=total // 3600, minutes=total % 3600 // 60, seconds=total % 60)
