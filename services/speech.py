"""Speech to text for voice messages, with Whisper on the GPU that ChefNex already uses."""
from __future__ import annotations

import io
import os
import threading
import time

import numpy as np

MODEL = os.getenv("SPEECH_MODEL", "openai/whisper-large-v3-turbo")
DEVICE = os.getenv("SPEECH_MODEL_DEVICE", "cuda")
SAMPLE_RATE = 16000     # what Whisper expects
MAX_SECONDS = 120
SILENCE = 0.005         # loudest tenth of a second, 0 to 1. Whisper invents words for silence


class SpeechError(ValueError):
    """Its message is a code the app can show."""


def decode_audio(data: bytes, max_seconds: int = MAX_SECONDS) -> np.ndarray:
    """Any audio file as mono samples from -1 to 1. Stops reading once it is too long."""
    import av

    pieces, length = [], 0
    try:
        with av.open(io.BytesIO(data)) as container:
            if not container.streams.audio:
                raise SpeechError("bad_audio")
            resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
            for frame in container.decode(container.streams.audio[0]):
                for out in resampler.resample(frame):
                    pieces.append(out.to_ndarray().reshape(-1))
                    length += pieces[-1].size
                if length > max_seconds * SAMPLE_RATE:
                    raise SpeechError("audio_too_long")
            pieces += [out.to_ndarray().reshape(-1) for out in resampler.resample(None)]
    except av.error.FFmpegError as exc:
        raise SpeechError("bad_audio") from exc
    if not pieces:
        raise SpeechError("no_speech")
    return np.concatenate(pieces).astype(np.float32)


def is_silent(audio: np.ndarray) -> bool:
    window = SAMPLE_RATE // 10
    if audio.size < window:
        return True
    windows = audio[:audio.size // window * window].reshape(-1, window)
    return float(np.sqrt((windows ** 2).mean(axis=1)).max()) < SILENCE


class Transcriber:
    def __init__(self) -> None:
        import torch
        from transformers import WhisperForConditionalGeneration, WhisperProcessor

        self.device = torch.device(DEVICE if torch.cuda.is_available() else "cpu")
        self.dtype = torch.float16 if self.device.type == "cuda" else torch.float32
        self.processor = WhisperProcessor.from_pretrained(MODEL)
        self.model = WhisperForConditionalGeneration.from_pretrained(
            MODEL, dtype=self.dtype).to(self.device).eval()
        self.lock = threading.Lock()  # one recording at a time
        print(f"[speech] Loaded {MODEL} on {self.device}")

    def transcribe(self, data: bytes) -> str:
        """The words in an audio file, always heard as English."""
        import torch

        audio = decode_audio(data)
        if is_silent(audio):
            raise SpeechError("no_speech")
        start = time.perf_counter()
        # Padded to at least the 30 seconds Whisper works in. Longer audio is read in steps.
        inputs = self.processor(
            audio, sampling_rate=SAMPLE_RATE, return_tensors="pt", padding="max_length",
            truncation=False, return_attention_mask=True).to(self.device, self.dtype)
        with self.lock, torch.inference_mode():
            tokens = self.model.generate(
                **inputs, language="en", task="transcribe", return_timestamps=True,
                temperature=(0.0, 0.2, 0.4), compression_ratio_threshold=1.35,
                logprob_threshold=-1.0, no_speech_threshold=0.6)
        text = self.processor.batch_decode(tokens, skip_special_tokens=True)[0].strip()
        print(f"[speech] {audio.size / SAMPLE_RATE:.1f}s of audio in {time.perf_counter() - start:.2f}s")
        if not any(c.isalnum() for c in text):
            raise SpeechError("no_speech")
        return text
