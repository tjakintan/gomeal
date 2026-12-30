"""Text to speech for spoken replies, with Amazon Polly."""
from __future__ import annotations

import os
import re

import boto3
from botocore.config import Config

REGION = os.getenv("POLLY_REGION", "us-east-1")  # us-east-2 has no neural voices
VOICES = ("Danielle", "Ruth", "Joanna", "Matthew", "Stephen", "Gregory")
MAX_TEXT = 1500  # Polly takes 3000 characters, but nobody listens to that much


def speakable(text: str, limit: int = MAX_TEXT) -> str:
    """The text without what sounds wrong out loud. Long text stops at the end of a sentence."""
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)               # links
    text = re.sub(r"^\s*(?:#+|[-*•]|>)\s+", "", text, flags=re.M)       # headings and bullets
    text = re.sub(r"[*_`~#]+", "", text)
    text = re.sub(r"[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]", "", text)  # emoji
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"(?<=[^\s.!?:;,])\s*\n\s*", ". ", text.strip())     # a pause between lines
    text = re.sub(r"\s*\n\s*", " ", text)
    if len(text) <= limit:
        return text
    cut = text[:limit]
    end = max(cut.rfind(mark) for mark in (". ", "! ", "? "))
    return cut[:end + 1] if end > 0 else cut.rsplit(" ", 1)[0]



ENDING = re.compile(r"[.!?:]+[\"'\u201d\u2019)*_]*\s+|\n+")
NO_ENDING = re.compile(r"(?:^|[\s(])(?:\d+|[A-Za-z]|e\.g|i\.e|approx|min|tbsp|tsp|oz|lbs?|vs|Dr|Mrs?|Ms|St)\.\s*$", re.I)
MIN_PART = 15  # shorter sentences ("Sure!") are read together with the next one


class Sentences:
    """Cuts a reply that is still being written into parts that can be read out already."""

    def __init__(self) -> None:
        self.rest = ""

    def add(self, text: str) -> list[str]:
        self.rest += text
        parts, start = [], 0
        for ending in ENDING.finditer(self.rest):
            part = self.rest[start:ending.end()]
            if len(part.strip()) < MIN_PART or NO_ENDING.search(part):
                continue
            parts.append(part)
            start = ending.end()
        self.rest = self.rest[start:]
        return parts

    def finish(self) -> list[str]:
        """What is left, when no more text follows for now."""
        rest, self.rest = self.rest, ""
        return [rest] if rest.strip() else []


class Speaker:
    def __init__(self, client=None) -> None:
        self.client = client or boto3.client("polly", region_name=REGION, config=Config(
            connect_timeout=5, read_timeout=20, retries={"max_attempts": 2, "mode": "standard"}))

    def speak(self, text: str, voice: str) -> bytes:
        """An mp3."""
        reply = self.client.synthesize_speech(
            Engine="neural", VoiceId=voice, OutputFormat="mp3", Text=text)
        return reply["AudioStream"].read()
