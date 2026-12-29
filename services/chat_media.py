"""Keeps the photos and videos of a chat in S3, as <user>/ai_messages/<id>.

They are private: nobody can open them without a link from url(), which stops working by itself.
"""
from __future__ import annotations

import io
import os
import uuid
from functools import lru_cache
from urllib.parse import unquote, urlsplit

BUCKET = os.getenv("CHAT_MEDIA_BUCKET", "gomeal-storage")
FOLDER = "ai_messages"
MAX_IMAGE_SIZE = 2048
LINK_SECONDS = 12 * 60 * 60


@lru_cache(maxsize=1)
def _s3():
    import boto3
    from botocore.config import Config

    region = os.getenv("AWS_REGION", "us-east-2")
    return boto3.client(
        "s3", region_name=region, endpoint_url=f"https://s3.{region}.amazonaws.com",
        config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"},
                      connect_timeout=5, read_timeout=30))


def _photo(data: bytes) -> bytes:
    """Always re-encoded: upright, not huge, a jpeg, and without metadata such as the GPS position."""
    from PIL import Image, ImageOps
    from pillow_heif import register_heif_opener

    register_heif_opener()  # iPhone photos

    image = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    image.thumbnail((MAX_IMAGE_SIZE, MAX_IMAGE_SIZE))
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=85)
    return buffer.getvalue()


def _video_type(data: bytes) -> tuple[str, str]:
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "webm", "video/webm"
    if data[4:12] == b"ftypqt  ":
        return "mov", "video/quicktime"
    return "mp4", "video/mp4"


def _key_in_bucket(url: str) -> str | None:
    parts = urlsplit(url)
    ours = (parts.hostname or "").startswith(f"{BUCKET}.s3.")
    return unquote(parts.path.lstrip("/")) if ours else None


def save(sub: str, media: bytes | str, kind: str) -> str | None:
    """The key to remember. None for a link to another place, which is not copied.
    media has been read as a photo or video before, so it is one the user may see."""
    name = f"{sub}/{FOLDER}/{uuid.uuid4().hex}"
    if isinstance(media, str):
        source = _key_in_bucket(media)
        if not source:
            return None
        extension = os.path.splitext(source)[1][:5] or (".mp4" if kind == "video" else ".jpg")
        _s3().copy_object(Bucket=BUCKET, Key=name + extension,
                          CopySource={"Bucket": BUCKET, "Key": source})
        return name + extension
    if kind == "video":
        body, (extension, content_type) = media, _video_type(media)
    else:
        body, extension, content_type = _photo(media), "jpg", "image/jpeg"
    _s3().put_object(Bucket=BUCKET, Key=f"{name}.{extension}", Body=body, ContentType=content_type)
    return f"{name}.{extension}"


def url(key: str) -> str:
    return _s3().generate_presigned_url(
        "get_object", Params={"Bucket": BUCKET, "Key": key}, ExpiresIn=LINK_SECONDS)


def delete(keys: list[str]) -> None:
    for start in range(0, len(keys), 1000):
        _s3().delete_objects(Bucket=BUCKET, Delete={
            "Objects": [{"Key": key} for key in keys[start:start + 1000]], "Quiet": True})
