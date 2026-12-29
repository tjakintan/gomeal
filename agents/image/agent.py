"""Reads the photo or video sent with a message, and finds posts that look like it."""
from __future__ import annotations

import io

from PIL import Image

from agents.context.agent import ALLERGIES, Action, Agent, Turn, strings
from agents.image import media as media_files
from agents.image.media import MediaError


def load_picture(media: bytes | str) -> list:
    """The bytes or https URL of a photo or a video -> its frames."""
    try:
        if isinstance(media, str):
            if not media.startswith("https://"):  # it would be read as an S3 key
                raise ValueError("not an https URL")
            return media_files.load_media(media)
        return media_files.load_frames(media)
    except (ValueError, OSError, Image.DecompressionBombError) as exc:
        print(f"[chat] bad media: {type(exc).__name__}: {exc}")
        raise MediaError(str(exc)) from exc


def picture_blocks(frames: list) -> list[dict]:
    """Frames as Bedrock content. Re-encoding also drops metadata such as the GPS position."""
    blocks: list[dict] = []
    for frame in frames:
        if frame.seconds is not None:
            blocks.append({"text": f"Video frame at {frame.seconds:.1f}s:"})
        buffer = io.BytesIO()
        frame.image.save(buffer, "JPEG", quality=85)
        blocks.append({"image": {"format": "jpeg", "source": {"bytes": buffer.getvalue()}}})
    return blocks


class ImageAgent(Agent):
    NAME = "image"

    def __init__(self, post_agent, similar_posts) -> None:
        """similar_posts: PIL image -> post ids, closest first."""
        self.post_agent, self.similar_posts = post_agent, similar_posts

    def actions(self) -> list[Action]:
        return [Action("find_similar_posts", "Find posts that look like the photo or video "
                       "the user sent with this message.", self.similar, {"allergies": ALLERGIES})]

    def similar(self, args: dict, turn: Turn) -> dict:
        if not turn.frames:
            raise ValueError("there is no photo or video with this message")
        turn.add_allergies(strings(args.get("allergies")))
        # Late frames of a cooking video show the finished dish.
        ids = self.similar_posts(turn.frames[-1].image)
        return self.post_agent.show_posts(turn, ids=ids, limit=5)
