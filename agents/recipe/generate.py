"""
Recipe generation: a dish name, an image or a video becomes a full recipe.

    input -> ContextBuilder -> RecipeContext -> five generators -> recipe fields
"""
from __future__ import annotations

import threading
from contextlib import nullcontext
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
        llm: writes everything, and has QwenChat's complete(), such as BedrockChat. Pictures are
        always looked at by the model on the GPU, which also writes when there is no llm."""
        eyes = QwenChat(detector)
        self._on_gpu = llm is None
        llm = llm or eyes
        self.context_builder = ContextBuilder(llm)
        self.picture_context_builder = ContextBuilder(eyes)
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
        # The GPU does one thing at a time, so what needs it waits in line
        with self._lock if self._on_gpu or request.m else nullcontext():
            context = self.context(request.n or "", request.m or "")
        generators = list(self.generators.values()) if request.q == "all" else [self.generators[request.q]]
        with self._lock if self._on_gpu else nullcontext():
            return context, generate_fields(generators, context)

    def context(self, name: str = "", media: str = "") -> RecipeContext:
        name, media = name.strip(), media.strip()
        if not name and not media:
            raise ValueError("a dish name or a media URL is required")
        key = (name.lower(), media)
        if key not in self._contexts:
            frames = load_media(media) if media else []
            builder = self.picture_context_builder if frames else self.context_builder
            self._contexts[key] = builder.build(name, frames)
        return self._contexts[key]
