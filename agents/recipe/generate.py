"""
Recipe generation: a dish name, an image or a video becomes a full recipe.

    input -> ContextBuilder -> RecipeContext -> five generators -> recipe fields
"""
from __future__ import annotations

import threading
from typing import Any

from cachetools import TTLCache

from agents.description import DescriptionGenerator
from agents.dietary import DietaryGenerator
from agents.image.media import load_media
from agents.ingredient.generate import IngredientGenerator
from agents.nutrition import NutritionGenerator
from agents.context.base import FieldGenerator, generate_fields
from agents.context.builder import ContextBuilder
from agents.context.llm import QwenChat
from agents.steps import StepsGenerator
from schemas import GenerateRequest, RecipeContext


class RecipeGenerator:
    def __init__(self, detector, extractor, llm=None) -> None:
        """Reuses the loaded IngredientImageDetector model and IngredientExtractor.
        llm: anything with QwenChat's complete(), such as BedrockChat."""
        llm = llm or QwenChat(detector)
        self.context_builder = ContextBuilder(llm)
        generators: list[FieldGenerator] = [
            IngredientGenerator(llm, extractor),
            StepsGenerator(llm),
            DietaryGenerator(llm),
            NutritionGenerator(llm),
            DescriptionGenerator(llm),
        ]
        self.generators = {g.FIELD: g for g in generators}

        # Asking for one field at a time still analyzes the input only once.
        self._contexts: TTLCache = TTLCache(maxsize=256, ttl=900)
        self._lock = threading.Lock()

    def generate(self, request: GenerateRequest) -> tuple[RecipeContext, dict[str, Any]]:
        """The context, and {field: value} for the requested field or for every field."""
        with self._lock:  # the GPU does one recipe at a time anyway
            context = self.context(request.n or "", request.m or "")
            if request.q == "all":
                generators = list(self.generators.values())
            else:
                generators = [self.generators[request.q]]
            return context, generate_fields(generators, context)

    def context(self, name: str = "", media: str = "") -> RecipeContext:
        name, media = name.strip(), media.strip()
        if not name and not media:
            raise ValueError("a dish name or a media URL is required")
        key = (name.lower(), media)
        if key not in self._contexts:
            frames = load_media(media) if media else []
            self._contexts[key] = self.context_builder.build(name, frames)
        return self._contexts[key]
