"""
What every agent the chat can route to has in common.

An agent is a folder with a README.md and an Agent subclass that offers actions. The chat
model sees the actions as tools, and the README's "When to use" section as its routing rules.
"""
from __future__ import annotations

import inspect
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from agents.context.allergens import resolve

DIETS = ["vegetarian", "vegan", "gluten_free", "dairy_free", "nut_free", "keto", "halal",
         "pescatarian", "kosher"]
ALLERGIES = {"type": "array", "items": {"type": "string"},
             "description": "Every allergy the user has mentioned"}


@dataclass
class Card:
    """Something the app draws. It is sent after the reply's text."""
    event: str
    data: dict
    save: Callable[[str], dict] | None = None  # message id -> extra fields, such as a new row's id


@dataclass
class Turn:
    """What the agents share while one message is answered."""
    sub: str
    emit: Callable[[str, dict], None]
    allergies: list[str] = field(default_factory=list)
    frames: list = field(default_factory=list)       # the photo or video sent with the message
    post_id: int | None = None                       # the post the user is looking at
    posts: dict[int, dict] = field(default_factory=dict)
    cards: list[Card] = field(default_factory=list)
    dropped: bool = False

    def show(self, event: str, data: dict, save=None) -> None:
        if not any((c.event, c.data) == (event, data) for c in self.cards):
            self.cards.append(Card(event, data, save))

    def add_allergies(self, names: list[str]) -> tuple[list[str], list[str]]:
        """Allergies can be added, never removed. Returns resolve() of all of them."""
        before = resolve(self.allergies)
        self.allergies += [n for n in names if n not in self.allergies]
        after = resolve(self.allergies)
        food = [c for c in self.cards if c.event.startswith("chat_recipe")]
        if after != before and (self.posts or food):
            # Found before the allergy was known, so never checked for it.
            self.posts.clear()
            self.cards = [c for c in self.cards if c not in food]
            self.dropped = True
        return after


@dataclass
class Action:
    name: str
    description: str
    run: Callable[[dict, Turn], dict]  # raises ValueError with a message for the model
    properties: dict = field(default_factory=dict)
    required: list[str] = field(default_factory=list)

    @property
    def tool(self) -> dict:
        return {"toolSpec": {"name": self.name, "description": self.description,
                             "inputSchema": {"json": {"type": "object", "properties": self.properties,
                                                      "required": self.required}}}}


class Agent:
    NAME: str

    def actions(self) -> list[Action]:
        raise NotImplementedError

    def notes(self, sub: str) -> list[str]:
        """What the chat model should know about this user before it picks a tool."""
        return []

    def readme(self) -> str:
        return (Path(inspect.getfile(type(self))).parent / "README.md").read_text(encoding="utf-8")

    def when_to_use(self) -> str:
        """The README section that tells the chat model when to pick this agent."""
        _, found, rest = self.readme().partition("## When to use\n")
        if not found:
            raise ValueError(f"the {self.NAME} README has no 'When to use' section")
        return rest.partition("\n## ")[0].strip()


def plain(value: Any) -> Any:
    """Pydantic models, also inside lists -> plain JSON values."""
    if hasattr(value, "model_dump"):
        return value.model_dump(mode="json")
    if isinstance(value, list):
        return [plain(v) for v in value]
    return value


def strings(value: Any) -> list[str]:
    if isinstance(value, str):
        value = [value]
    return [v.strip()[:80] for v in value if isinstance(v, str) and v.strip()][:20] \
        if isinstance(value, list) else []


def text_arg(args: dict, name: str, limit: int = 100) -> str:
    return " ".join(str(args.get(name) or "").split())[:limit]


def int_arg(args: dict, name: str, default: int, low: int, high: int) -> int:
    value = args.get(name)
    return max(low, min(high, value)) if type(value) is int else default
