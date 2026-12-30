"""
POST /generate: a recipe, or one part of it, from a dish name and/or a media URL.
POST /generate/feedback: a user's 👍 or 👎 on the result.
"""
import os
import threading
import uuid

from cachetools import TTLCache
from fastapi import APIRouter, Depends, HTTPException
from fastapi.encoders import jsonable_encoder

from agents.image.media import MediaError
from agents.recipe import RecipeGenerator
from agents.context.builder import NoDishError
from deps.auth import _user, _user_or_service
from routes.feedback import save_generation_feedback
from schemas import GenerateFeedbackRequest, GenerateRequest, GenerateResponse

PIPELINE_VERSION = os.getenv("VLM_MODEL", "Qwen/Qwen3-VL-4B-Instruct")


def generate_router(detector, extractor, llm=None) -> APIRouter:
    """llm: as in RecipeGenerator."""
    router = APIRouter()
    recipes = RecipeGenerator(detector, extractor, llm=llm)

    # generation id -> what to store with a rating. Recipes nobody rates just expire.
    recent: TTLCache = TTLCache(maxsize=500, ttl=3600)
    recent_lock = threading.Lock()

    # A plain def, so FastAPI runs it off the event loop and sockets stay responsive.
    # With q="all" every field is returned, otherwise only the one asked for.
    @router.post("/generate", response_model=GenerateResponse | dict)
    def generate(body: GenerateRequest, user: dict = Depends(_user_or_service)):
        print(f"[generate] user={user.get('sub')} field={body.q}")
        if not (body.n or "").strip() and not (body.m or "").strip():
            raise HTTPException(422, "name_or_media_required")
        try:
            context, fields = recipes.generate(body)
        except NoDishError:
            raise HTTPException(422, "no_dish_found")
        except MediaError as exc:
            print(f"[generate] bad media: {exc}")
            raise HTTPException(422, "bad_media")
        except Exception as exc:
            print(f"[generate] error: {type(exc).__name__}: {exc}")
            raise HTTPException(500, "generation_failed")

        generation_id = uuid.uuid4().hex
        with recent_lock:
            recent[generation_id] = {
                "sub": user.get("sub"),
                "trace": jsonable_encoder({"request": body, "context": context, "result": fields}),
            }
        return {"generation_id": generation_id, **fields}

    # Users only: every rating belongs to a row in the users table.
    @router.post("/generate/feedback")
    def feedback(body: GenerateFeedbackRequest, user: dict = Depends(_user)):
        with recent_lock:
            generation = recent.get(body.generation_id)
        # A recipe that one of our services asked for may be rated by the user it was for.
        if not generation or generation["sub"] not in (user.get("sub"), "service"):
            raise HTTPException(404, "generation_expired")
        if body.field != "all" and body.field not in generation["trace"]["result"]:
            raise HTTPException(422, "field_not_generated")
        try:
            feedback_id = save_generation_feedback(
                user_sub=user["sub"], generation_id=body.generation_id, field=body.field,
                rating=body.rating, reason=body.reason, pipeline_version=PIPELINE_VERSION,
                trace=generation["trace"])
        except Exception as exc:
            print(f"[generate] feedback error: {type(exc).__name__}: {exc}")
            raise HTTPException(500, "feedback_failed")
        return {"ok": True, "id": feedback_id}

    return router
