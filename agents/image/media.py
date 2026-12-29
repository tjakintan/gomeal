"""Turn a media source into PIL frames: one for an image, several for a video."""
from __future__ import annotations

import base64
import io
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from urllib.parse import urlsplit

from PIL import Image, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener

register_heif_opener()  # iPhone photos, which the app often uploads named .jpg

MAX_MEDIA_BYTES = 100 * 1024 * 1024
MAX_IMAGE_SIZE = 768
MAX_VIDEO_FRAME_SIZE = 512   # smaller, because every frame goes in the same prompt
VIDEO_FRAMES = 8


class MediaError(ValueError):
    """The media could not be fetched or read."""


@dataclass
class Frame:
    image: Image.Image
    seconds: float | None = None   # position in the video; None for a still image


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch_bytes(source: str, max_bytes: int = MAX_MEDIA_BYTES) -> bytes:
    """source is an https URL on an allowed host, or an S3 key in MEDIA_BUCKET."""
    prefix = "data" + ":image/jpeg;base64,"
    parts = urlsplit(source[:2000])
    if source.startswith(prefix):  # a video frame from the moderation worker
        data = base64.b64decode(source[len(prefix):], validate=True)
    elif parts.scheme:
        allowed = {h.strip() for h in os.getenv("MEDIA_ALLOWED_HOSTS", "").split(",") if h.strip()}
        if parts.scheme != "https" or parts.hostname not in allowed:
            raise ValueError("media host is not allowed")
        with urllib.request.build_opener(_NoRedirect).open(source, timeout=10) as resp:
            data = resp.read(max_bytes + 1)
    else:
        import boto3

        obj = boto3.client("s3").get_object(Bucket=os.environ["MEDIA_BUCKET"], Key=source)
        data = obj["Body"].read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("media is too large")
    return data


def load_media(source: str) -> list[Frame]:
    """Fetch and decode an image or a video. Any problem with it is a MediaError."""
    try:
        return load_frames(fetch_bytes(source))
    except (ValueError, urllib.error.URLError, Image.DecompressionBombError) as exc:
        raise MediaError(f"{type(exc).__name__}: {exc}") from exc


def load_frames(data: bytes, max_frames: int = VIDEO_FRAMES) -> list[Frame]:
    """Image bytes give one frame. Video bytes give up to max_frames, in time order."""
    try:
        image = Image.open(io.BytesIO(data))
        image = ImageOps.exif_transpose(image).convert("RGB")
    except UnidentifiedImageError:
        return _video_frames(data, max_frames)
    except OSError as exc:  # a truncated file
        raise ValueError("image is damaged") from exc
    image.thumbnail((MAX_IMAGE_SIZE, MAX_IMAGE_SIZE))
    return [Frame(image)]


def _video_frames(data: bytes, max_frames: int) -> list[Frame]:
    import av

    try:
        with av.open(io.BytesIO(data)) as container:
            if not container.streams.video:
                raise ValueError("media has no video")
            stream = container.streams.video[0]
            if container.duration:
                frames = _sample(container, stream, container.duration / av.time_base, max_frames)
            else:
                frames = _sample_unknown_length(container, stream, max_frames)
    except av.error.FFmpegError as exc:
        raise ValueError("media is not a readable image or video") from exc
    if not frames:
        raise ValueError("video has no frames")
    return frames


def _sample(container, stream, duration: float, max_frames: int) -> list[Frame]:
    """One frame from the middle of each of max_frames equal slices of the video."""
    start = float((stream.start_time or 0) * stream.time_base)
    frame_length = float(1 / stream.average_rate) if stream.average_rate else 0.0
    frames: list[Frame] = []
    for i in range(max_frames):
        target = start + duration * (i + 0.5) / max_frames
        container.seek(int(target / stream.time_base), stream=stream)  # keyframe before target
        found = None
        for frame in container.decode(stream):
            found = frame
            if frame.time is None or frame.time + frame_length > target:
                break
        if found is None:
            continue
        seconds = max(0.0, (target if found.time is None else found.time) - start)
        if frames and seconds <= frames[-1].seconds:
            continue  # very short video: this frame was already taken
        frames.append(_to_frame(found, seconds))
    return frames


def _sample_unknown_length(container, stream, max_frames: int) -> list[Frame]:
    """Some WebM files carry no duration: keep one frame a second, then thin them out."""
    kept: list[Frame] = []
    step = 1.0
    for frame in container.decode(stream):
        seconds = frame.time or 0.0
        if kept and seconds < kept[-1].seconds + step:
            continue
        kept.append(_to_frame(frame, seconds))
        if len(kept) == 2 * max_frames:
            kept, step = kept[::2], step * 2
    if len(kept) <= max_frames:
        return kept
    return [kept[i * len(kept) // max_frames] for i in range(max_frames)]


def _to_frame(frame, seconds: float) -> Frame:
    image = frame.to_image()
    if frame.rotation:  # phones store portrait video sideways plus a rotation
        image = image.rotate(frame.rotation, expand=True)
    image.thumbnail((MAX_VIDEO_FRAME_SIZE, MAX_VIDEO_FRAME_SIZE))
    return Frame(image, seconds)
