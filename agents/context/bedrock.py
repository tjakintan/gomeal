"""Text generation on Amazon Bedrock, with the same complete() as QwenChat."""
from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor

import boto3
from botocore.config import Config

REGION = os.getenv("BEDROCK_REGION", "us-east-2")
CHAT_MODEL = os.getenv("CHAT_MODEL", "us.anthropic.claude-haiku-5-5")
THINKING = 3000  # tokens on top of the reply: the model may think first, and that counts too


def bedrock_client():
    return boto3.client("bedrock-runtime", region_name=REGION, config=Config(
        connect_timeout=5, read_timeout=60, retries={"max_attempts": 2, "mode": "standard"}))


class BedrockChat:
    """Drop-in for QwenChat when there are no images. Prompts run in parallel."""

    def __init__(self, client=None, model: str = CHAT_MODEL) -> None:
        self.client = client or bedrock_client()
        self.model = model

    def complete(self, prompts: list[str], max_new_tokens: int = 1500, frames=()) -> list[str]:
        if len(frames):
            raise ValueError("BedrockChat is text only")
        with ThreadPoolExecutor(max_workers=max(1, min(5, len(prompts)))) as pool:
            return list(pool.map(lambda p: self._one(p, max_new_tokens), prompts))

    def _one(self, prompt: str, max_tokens: int) -> str:
        reply = self.client.converse(
            modelId=self.model,
            messages=[{"role": "user", "content": [{"text": prompt}]}],
            inferenceConfig={"maxTokens": max_tokens + THINKING})
        return "".join(b.get("text", "") for b in reply["output"]["message"]["content"])
