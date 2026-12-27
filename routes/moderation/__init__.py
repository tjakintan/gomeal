"""POST /moderate/image, called only by the moderation worker."""
import hmac
import os

from fastapi import APIRouter, Header, HTTPException

from agents.image.moderator import PostImageModerator
from schemas import PostImageRequest, PostImageResponse


def moderation_router(detector) -> APIRouter:
    router = APIRouter()
    moderator = PostImageModerator(detector)

    # A plain def, so FastAPI runs it off the event loop and sockets stay responsive.
    @router.post("/moderate/image", response_model=PostImageResponse | None)
    def moderate_image(body: PostImageRequest, authorization: str = Header("")):
        key = os.getenv("CHEFNEX_API_KEY")
        if not key:
            raise HTTPException(503, "moderation_not_configured")
        if not hmac.compare_digest(authorization.encode(), f"Bearer {key}".encode()):
            raise HTTPException(401, "unauthorized_access")
        try:
            return moderator.moderate(body)
        except ValueError:
            raise HTTPException(422, "bad_image")
        except Exception as exc:
            print(f"[moderation] error: {type(exc).__name__}: {exc}")
            raise HTTPException(500, "moderation_failed")

    return router