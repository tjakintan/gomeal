"""Text generation with the Qwen model that ChefNex already has loaded."""
from __future__ import annotations

import base64
import io
import json
import os
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any


class QwenChat:
    def __init__(self, detector) -> None:
        self.detector = detector      # IngredientImageDetector, for its model
        self.lock = threading.Lock()  # one generation at a time

    def complete(self, prompts: list[str], *, max_new_tokens: int, frames=()) -> list[str]:
        """
        One reply per prompt. All prompts are generated as a single batch, which
        is much faster than one after another. Every prompt sees all the frames.
        """
        contents = [self._content(prompt, frames) for prompt in prompts]
        start = time.perf_counter()
        generate = self._remote if os.getenv("LLM_BASE_URL") else self._local
        replies = generate(contents, max_new_tokens)
        print(f"[QwenChat] {len(prompts)} replies in {time.perf_counter() - start:.2f}s")
        return replies

    @staticmethod
    def _content(prompt: str, frames) -> list[dict[str, Any]]:
        content: list[dict[str, Any]] = []
        for number, frame in enumerate(frames, start=1):
            if frame.seconds is not None:
                label = f"Frame {number} of {len(frames)}, at {frame.seconds:.1f} seconds:"
                content.append({"type": "text", "text": label})
            content.append({"type": "image", "image": frame.image})
        content.append({"type": "text", "text": prompt})
        return content

    def _local(self, contents: list[list[dict]], max_new_tokens: int) -> list[str]:
        import torch

        processor, model = self.detector.processor, self.detector.model
        messages = [[{"role": "user", "content": content}] for content in contents]
        with self.lock, torch.inference_mode():
            # Left padding, so that every reply starts right after its prompt.
            inputs = processor.apply_chat_template(
                messages, tokenize=True, add_generation_prompt=True,
                return_dict=True, return_tensors="pt",
                padding=True, padding_side="left").to(self.detector.device)
            output = model.generate(**inputs, max_new_tokens=max_new_tokens, do_sample=False)
        new_tokens = output[:, inputs["input_ids"].shape[-1]:]
        return processor.batch_decode(new_tokens, skip_special_tokens=True)

    def _remote(self, contents: list[list[dict]], max_new_tokens: int) -> list[str]:
        """OpenAI-compatible server (vLLM), which batches parallel requests itself."""
        with ThreadPoolExecutor(max_workers=len(contents)) as pool:
            return list(pool.map(lambda c: self._remote_one(c, max_new_tokens), contents))

    @staticmethod
    def _remote_one(content: list[dict], max_new_tokens: int) -> str:
        parts = []
        for part in content:
            if part["type"] == "image":
                buffer = io.BytesIO()
                part["image"].save(buffer, "JPEG", quality=90)
                url = "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()
                part = {"type": "image_url", "image_url": {"url": url}}
            parts.append(part)
        base = os.environ["LLM_BASE_URL"].rstrip("/").removesuffix("/v1")
        body = {"model": os.environ["VLM_MODEL"], "temperature": 0,
                "max_tokens": max_new_tokens,
                "messages": [{"role": "user", "content": parts}]}
        request = urllib.request.Request(
            f"{base}/v1/chat/completions", data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=120) as resp:
            return json.load(resp)["choices"][0]["message"]["content"]
