"""Base for the agents that answer about one part of a recipe, such as its nutrition."""
from __future__ import annotations

from typing import Any, Callable

from agents.context.agent import ALLERGIES, Action, Agent, Turn, plain, strings, text_arg
from agents.context.allergens import matches


class FieldAgent(Agent):
    FIELD: str          # as in schemas.GenerateField
    ACTION: str
    DESCRIPTION: str

    def __init__(self, posts, write_field: Callable[[str, str], Any]) -> None:
        """posts: PostStore. write_field: (request, field) -> that field of a new recipe."""
        self.posts, self.write_field = posts, write_field

    def actions(self) -> list[Action]:
        return [Action(self.ACTION, self.DESCRIPTION, self.run, {
            "dish": {"type": "string", "description": "Short dish name, for a dish that is not a post"},
            "post_id": {"type": "integer", "description": "A post a tool returned, or the open post"},
            "constraints": {"type": "array", "items": {"type": "string"},
                            "description": "For a dish: such as vegan or 2 servings"},
            "allergies": ALLERGIES})]

    def run(self, args: dict, turn: Turn) -> dict:
        _, terms = turn.add_allergies(strings(args.get("allergies")))
        dish = text_arg(args, "dish")
        post_id = args.get("post_id") if type(args.get("post_id")) is int else None
        if not dish and post_id is None:
            post_id = turn.post_id
        if post_id is not None:
            post = self.posts.full_post(turn.sub, post_id)
            if not post:
                raise ValueError("there is no such post")
            turn.post_id = post_id  # what "it" means in the next message
            dish, value, source = post["dish_name"], post[self.FIELD], "post"
        elif dish:
            limits = strings(args.get("constraints")) + [f"no {a}" for a in turn.allergies]
            request = (f"{dish} ({', '.join(limits)})" if limits else dish)[:200]
            value, source = plain(self.write_field(request, self.FIELD)), "ai"
        else:
            raise ValueError("dish or post_id is required")
        found = matches(self._texts(value), terms)
        if found and source == "ai":
            raise ValueError(f"Thrown away: it may contain {', '.join(found[:5])}. Tell the user.")
        turn.show("chat_recipe_part", {"field": self.FIELD, "dish_name": dish, "post_id": post_id,
                                       "source": source, "data": value})
        result = {"dish_name": dish, "source": source, self.FIELD: self.brief(value)}
        if turn.allergies:
            result["allergen_warning"] = found or "no match found, which does not mean safe"
        return result

    @staticmethod
    def _texts(value: Any) -> list[str]:
        if isinstance(value, str):
            return [value]
        if isinstance(value, list):
            return [str(v.get("name") or v.get("description") or "") for v in value
                    if isinstance(v, dict)]
        return []

    def brief(self, value: Any) -> Any:
        """What the model gets to read. The app's card has everything."""
        return value
