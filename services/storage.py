"""Stores rated camera frames in S3, for reviewing mistakes and for training data."""
import io
import os
from functools import lru_cache

from PIL import Image

FRAME_PREFIX = "chefnex_image"


@lru_cache(maxsize=1)
def _s3():
    import boto3

    return boto3.client("s3", region_name=os.getenv("AWS_REGION"))


def upload_frame(frame_id: str, data: bytes, width: int, height: int, pixel_format: str) -> str:
    """Save a frame as chefnex_image/<frame_id>.jpg in S3_ML_BUCKET_NAME and return that key."""
    key = f"{FRAME_PREFIX}/{frame_id}.jpg"
    _s3().put_object(
        Bucket=os.environ["S3_ML_BUCKET_NAME"], Key=key,
        Body=_to_jpeg(data, width, height, pixel_format), ContentType="image/jpeg")
    return key


def _to_jpeg(data: bytes, width: int, height: int, pixel_format: str) -> bytes:
    """Always re-encoded, which also drops metadata such as the GPS position."""
    pixel_format = pixel_format.lower()
    if pixel_format in ("rgb", "rgba"):
        image = Image.frombytes(pixel_format.upper(), (width, height), data)
    else:
        image = Image.open(io.BytesIO(data))
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, "JPEG", quality=90)
    return buffer.getvalue()
