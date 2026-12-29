"""Write the short description shown with the recipe."""
from __future__ import annotations

from agents.context.base import FieldGenerator, parse_json
from schemas import RecipeContext


class DescriptionGenerator(FieldGenerator):
    FIELD = "description"
    INSTRUCTIONS = """
Write a description of this recipe for a cooking app.

- Two or three sentences, at most 60 words: what it is, how it tastes, when to serve it.
- Warm and concrete. No hashtags, no emoji, no health claims.
- Do not mention anything the context lists as uncertain.

{"description": "..."}
"""

    def parse(self, reply: str, context: RecipeContext) -> str:
        text = parse_json(reply).get("description")
        if not isinstance(text, str) or not text.strip():
            raise ValueError('"description" must be a non-empty string')
        return text.strip()
