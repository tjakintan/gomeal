"""
Recipe generation tests. The model and the catalog are faked, so this needs no GPU,
no database and no downloads, and runs in seconds:

    python -m unittest tests.test_generate -v
"""
import io
import json
import os
import sys
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import av
import jwt
import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

# These two packages load the real models when imported. Stand in for their
# __init__ files only; the modules inside them are the real ones.
ROOT = Path(__file__).resolve().parent.parent
for _name in ("image", "ingredient"):
    _package = types.ModuleType(f"agents.{_name}")
    _package.__path__ = [str(ROOT / "agents" / _name)]
    sys.modules.setdefault(f"agents.{_name}", _package)

os.environ.setdefault("JWT_ACCESS_SECRET", "test-secret-that-is-32-bytes-long")

# Importing the real one connects to the database.
_db = types.ModuleType("services.db")
_db.query = mock.Mock(return_value=[{"id": 5}])
sys.modules.setdefault("services.db", _db)

from agents.image import media  # noqa: E402
from agents.ingredient.generate import IngredientGenerator, _to_app_unit  # noqa: E402
from agents.context.llm import QwenChat  # noqa: E402
from agents.steps.generate import StepsGenerator, _seconds_in  # noqa: E402
from deps.auth import ACCESS_SECRET  # noqa: E402
from routes.generate import generate_router  # noqa: E402
from schemas import ImageFeedbackRequest  # noqa: E402
from services import storage  # noqa: E402

CONTEXT = {"dish_name": "Spaghetti carbonara", "summary": "Roman pasta.",
           "ingredients": ["spaghetti", "olive oil", "salt"], "cooking_method": "Boil and toss.",
           "servings": 2, "constraints": [], "uncertainties": ["type of cheese"]}
REPLIES = {
    "context": CONTEXT,
    "ingredients": {"ingredients": [
        {"name": "Spaghetti", "quantity": 200, "unit": "g"},
        {"name": "olive oil", "quantity": 2, "unit": "tbsp"},
        {"name": "salt", "quantity": None, "unit": ""}]},
    "steps": {"steps": [
        {"description": "Boil the pasta.", "timer": {"minutes": 90}},
        "Fry the pancetta.",
        {"description": "Toss and serve.", "timer": {"hours": 0, "minutes": 0, "seconds": 0}}]},
    "dietary": {"vegetarian": True, "vegan": True, "dairy_free": False, "other": "Contains egg."},
    "nutrition": {"calories": 650, "protein_g": 28, "carbs_g": 75, "sugar_g": 3, "fat_g": 26,
                  "saturated_fat_g": 9, "fiber_g": 3, "cholesterol_mg": 210, "sodium_mg": 700},
    "description": {"description": "Silky and rich."},
}
MARKERS = {"You are a chef": "context", "ingredient list": "ingredients",
           "cooking steps": "steps", "which diets": "dietary",
           "Estimate the nutrition": "nutrition", "Write a description": "description"}


class FakeQwen:
    """Answers each prompt by what it asks for. queue() overrides the next replies."""

    def __init__(self):
        self.calls = []   # (field, prompt, number of frames)
        self.queued = {}

    def queue(self, field, *replies):
        self.queued[field] = list(replies)

    def complete(self, _self, prompts, *, max_new_tokens, frames=()):
        out = []
        for prompt in prompts:
            field = next(f for marker, f in MARKERS.items() if marker in prompt)
            self.calls.append((field, prompt, len(frames)))
            queued = self.queued.get(field)
            out.append(queued.pop(0) if queued else json.dumps(REPLIES[field]))
        return out

    def count(self, field):
        return sum(call[0] == field for call in self.calls)


class FakeCatalog:
    def extract_components(self, names):
        match = {"match_type": "exact", "confidence": 0.99, "ingredient_id": 7, "name": "Spaghetti", "category": "pasta",
                 "normalized_name": "spaghetti", "source": "manual",
                 "media_url": "https://ok.test/s.png", "price": 1.5}
        return {n: {"match": match if n == "spaghetti" else None} for n in names}


def make_video(seconds=4, fps=10):
    """An MP4 that gets brighter over time, so frame order can be checked."""
    buffer = io.BytesIO()
    with av.open(buffer, "w", format="mp4") as out:
        stream = out.add_stream("mpeg4", rate=fps)
        stream.width, stream.height, stream.pix_fmt = 640, 360, "yuv420p"
        total = seconds * fps
        for i in range(total):
            pixels = np.full((360, 640, 3), 20 + 200 * i // total, np.uint8)
            out.mux(stream.encode(av.VideoFrame.from_ndarray(pixels, "rgb24")))
        out.mux(stream.encode())
    return buffer.getvalue()


def make_jpeg():
    buffer = io.BytesIO()
    Image.new("RGB", (1600, 900), "red").save(buffer, "JPEG")
    return buffer.getvalue()


class GenerateRouteTest(unittest.TestCase):
    def setUp(self):
        self.qwen = FakeQwen()
        for patch in (
            mock.patch.object(QwenChat, "complete", lambda s, *a, **k: self.qwen.complete(s, *a, **k)),
            mock.patch.dict(os.environ, {"CHEFNEX_API_KEY": "key", "MEDIA_ALLOWED_HOSTS": "ok.test"}),
            mock.patch("builtins.print"),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        app = FastAPI()
        app.include_router(generate_router(None, FakeCatalog()))
        self.client = TestClient(app)

    def post(self, key="key", **body):
        return self.client.post("/generate", json=body, headers={"Authorization": f"Bearer {key}"})

    def test_whole_recipe_from_a_name(self):
        response = self.post(n="carbonara")
        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertEqual(set(data), {"generation_id", "ingredients", "steps", "dietary", "nutrition", "description"})
        spaghetti, oil, salt = data["ingredients"]
        self.assertEqual((spaghetti["id"], spaghetti["quantity"], spaghetti["unit"]), (7, 200, "g"))
        self.assertEqual((spaghetti["price"], spaghetti["source"]), (1.5, "manual"))
        self.assertEqual((oil["id"], oil["quantity"], oil["unit"]), (None, 30, "ml"))
        self.assertIsNone(salt["quantity"])
        self.assertEqual([s["step_number"] for s in data["steps"]], [1, 2, 3])
        self.assertEqual(data["steps"][1]["description"], "Fry the pancetta.")
        self.assertEqual(data["steps"][0]["timer"], {"hours": 1, "minutes": 30, "seconds": 0})
        self.assertIsNone(data["steps"][2]["timer"])
        self.assertFalse(data["dietary"]["vegan"], "vegan cannot stand without dairy_free")
        self.assertTrue(data["dietary"]["pescatarian"], "vegetarian implies pescatarian")
        self.assertEqual(data["nutrition"]["servings"], 2, "servings come from the context")

    def test_all_generators_share_one_context(self):
        self.post(n="carbonara", q="steps")
        self.post(n="Carbonara ", q="nutrition")
        self.assertEqual(self.qwen.count("context"), 1)
        for field, prompt, _ in self.qwen.calls:
            if field != "context":
                self.assertIn('"dish_name":"Spaghetti carbonara"', prompt)

    def test_a_text_model_writes_and_the_gpu_model_only_looks(self):
        writer = FakeQwen()
        app = FastAPI()
        llm = mock.Mock(complete=lambda *args, **options: writer.complete(None, *args, **options))
        app.include_router(generate_router(None, FakeCatalog(), llm=llm))
        self.client = TestClient(app)
        self.assertEqual(self.post(n="carbonara", q="steps").status_code, 200)
        self.assertEqual(([c[0] for c in writer.calls], self.qwen.calls), (["context", "steps"], []))
        writer.calls.clear()
        with mock.patch.object(media, "fetch_bytes", return_value=make_jpeg()):
            self.assertEqual(self.post(m="https://ok.test/a.jpg", q="steps").status_code, 200)
        self.assertEqual([c[0] for c in self.qwen.calls], ["context"])
        self.assertEqual([(c[0], c[2]) for c in writer.calls], [("steps", 0)])

    def test_single_field(self):
        response = self.post(n="carbonara", q="description")
        data = response.json()
        self.assertEqual(len(data.pop("generation_id")), 32)
        self.assertEqual(data, {"description": "Silky and rich."})

    def test_video_frames_reach_only_the_context_step(self):
        with mock.patch.object(media, "fetch_bytes", return_value=make_video()):
            self.assertEqual(self.post(m="https://ok.test/a.mp4").status_code, 200)
        frames = {field: count for field, _, count in self.qwen.calls}
        self.assertEqual(frames.pop("context"), media.VIDEO_FRAMES)
        self.assertEqual(set(frames.values()), {0})

    def test_only_the_bad_reply_is_retried(self):
        self.qwen.queue("steps", '{"steps": [{"descr')
        self.assertEqual(self.post(n="carbonara").status_code, 200)
        self.assertEqual((self.qwen.count("steps"), self.qwen.count("dietary")), (2, 1))

    def test_weak_replies_are_retried_but_never_fail_the_recipe(self):
        def reply(quantity):
            return json.dumps({"ingredients": [
                {"name": name, "quantity": quantity, "unit": "g"} for name in CONTEXT["ingredients"]]})

        def quantity():
            response = self.post(n="egg", q="ingredients")
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()["ingredients"][0]["quantity"]

        self.qwen.queue("ingredients", reply(None), reply("1 1/2"))
        self.assertEqual(quantity(), 1.5)
        self.qwen.queue("ingredients", reply(None), "junk")
        self.assertIsNone(quantity())

    def test_ingredients_of_another_dish_are_never_returned(self):
        # Seen live: the video showed a parfait, the reply was the example from the prompt.
        parfait = {**CONTEXT, "dish_name": "Yogurt parfait",
                   "ingredients": ["yogurt", "strawberries", "mango", "kiwi"]}
        wrong = json.dumps({"ingredients": [{"name": "spaghetti", "quantity": 400, "unit": "g"},
                                            {"name": "egg", "quantity": 3, "unit": "whole"}]})
        right = json.dumps({"ingredients": [{"name": n, "quantity": 100, "unit": "g"}
                                            for n in ("greek yogurt", "strawberry", "mango", "kiwi")]})

        def names(*replies):
            self.qwen.queue("context", json.dumps(parfait))
            self.qwen.queue("ingredients", *replies)
            response = self.post(n=f"parfait {len(self.qwen.calls)}", q="ingredients")
            return [i["name"] for i in response.json()["ingredients"]]

        self.assertEqual(names(right), ["greek yogurt", "strawberry", "mango", "kiwi"])
        self.assertEqual(names(wrong, right), ["greek yogurt", "strawberry", "mango", "kiwi"])
        self.assertEqual(names(wrong, wrong), parfait["ingredients"])

    def test_seasoning_the_dish_does_not_have_is_dropped(self):
        def names(expected, replied):
            self.qwen.queue("context", json.dumps({**CONTEXT, "ingredients": expected}))
            self.qwen.queue("ingredients", json.dumps({"ingredients": [
                {"name": n, "quantity": q, "unit": "g" if q else ""} for n, q in replied.items()]}))
            response = self.post(n=f"dish {len(self.qwen.calls)}", q="ingredients")
            return [i["name"] for i in response.json()["ingredients"]]

        # Seen live: salt and pepper in a yogurt parfait.
        self.assertEqual(
            names(["yogurt", "mango"], {"yogurt": 200, "mango": 80, "salt": None, "pepper": None}),
            ["yogurt", "mango"])
        # Kept when the dish has it, or when it comes with an amount.
        self.assertEqual(
            names(["chicken", "sea salt"], {"chicken": 400, "salt": None, "water": 100}),
            ["chicken", "salt", "water"])

    def test_feedback(self):
        def token(sub):
            return jwt.encode({"sub": sub, "exp": time.time() + 60}, ACCESS_SECRET, "HS256")

        def rate(key, generation_id, **body):
            response = self.client.post(
                "/generate/feedback", headers={"Authorization": f"Bearer {key}"},
                json={"generation_id": generation_id, "rating": -1, **body})
            return response.status_code, response.json()

        mine = self.post(key=token("42"), n="soup", q="steps").json()["generation_id"]
        with mock.patch("routes.feedback.store.query", return_value=[{"id": 5}]) as query:
            self.assertEqual(rate(token("42"), mine, field="steps", reason="incomplete"),
                             (200, {"ok": True, "id": 5}))
            sql, values = query.call_args.args
            self.assertIn("WHERE item_id IS NULL", sql)
            self.assertEqual(values[:7], ("42", mine, None, "generation", "steps", -1, "incomplete"))
            trace = values[-1].adapted
            self.assertEqual(trace["request"]["n"], "soup")
            self.assertEqual(trace["context"]["dish_name"], "Spaghetti carbonara")
            self.assertEqual(len(trace["result"]["steps"]), 3)

            rate(token("42"), mine, rating=1, reason="incomplete")
            self.assertIsNone(query.call_args.args[1][6], "a reason only applies to a thumbs down")
            query.reset_mock()

            self.assertEqual(rate(token("7"), mine)[0], 404, "someone else's recipe")
            self.assertEqual(rate(token("42"), "0" * 32)[0], 404)
            self.assertEqual(rate("key", mine)[0], 401, "the API key is not a user")
            self.assertEqual(rate(token("42"), mine, field="nutrition")[1]["detail"], "field_not_generated")
            self.assertEqual(rate(token("42"), mine, rating=3)[0], 422)
            self.assertEqual(rate(token("42"), mine, reason="wrong_box")[0], 422)
            query.assert_not_called()

            made_by_a_service = self.post(n="soup").json()["generation_id"]
            self.assertEqual(rate(token("7"), made_by_a_service)[0], 200)

    def test_user_token_or_api_key(self):
        def token(secret=ACCESS_SECRET, expires_in=60):
            return jwt.encode({"sub": "42", "exp": time.time() + expires_in}, secret, "HS256")

        def status(key):
            response = self.post(key=key, n="soup", q="description")
            return response.status_code, response.json().get("detail")

        invalid = (401, "invalid_or_expired_token")
        self.assertEqual(status("key"), (200, None))
        self.assertEqual(status(token()), (200, None))
        self.assertEqual(status(token(expires_in=-60)), invalid)
        self.assertEqual(status(token(secret="x" * 32)), invalid)
        self.assertEqual(status("wrong"), invalid)
        no_header = self.client.post("/generate", json={"n": "soup"})
        self.assertEqual(no_header.json()["detail"], "unauthorized_access")

        # Without a configured key, an empty bearer token must not get in.
        with mock.patch.dict(os.environ, {"CHEFNEX_API_KEY": ""}):
            self.assertEqual(status("")[0], 401)
            self.assertEqual(status(token()), (200, None))

    def test_errors(self):
        self.assertEqual(self.post(key="wrong", n="x").status_code, 401)
        self.assertEqual(self.post().json()["detail"], "name_or_media_required")
        self.assertEqual(self.post(m="https://evil.test/a.jpg").json()["detail"], "bad_media")
        self.assertEqual(self.post(m="file:///etc/passwd").json()["detail"], "bad_media")
        self.qwen.queue("context", json.dumps({**CONTEXT, "dish_name": ""}))
        self.assertEqual(self.post(n="a chair").json()["detail"], "no_dish_found")
        self.qwen.queue("steps", "junk", "junk")
        self.assertEqual(self.post(n="soup", q="steps").status_code, 500)


class MediaTest(unittest.TestCase):
    def test_video_gives_ordered_frames(self):
        frames = media.load_frames(make_video())
        self.assertEqual(len(frames), media.VIDEO_FRAMES)
        times = [f.seconds for f in frames]
        self.assertEqual(times, sorted(times))
        self.assertLess(times[0], 0.6)
        self.assertGreater(times[-1], 3.4)
        light = [f.image.convert("L").getpixel((5, 5)) for f in frames]
        self.assertEqual(light, sorted(light))
        self.assertLessEqual(max(frames[0].image.size), media.MAX_VIDEO_FRAME_SIZE)

    def test_very_short_video(self):
        self.assertEqual(len(media.load_frames(make_video(seconds=1, fps=2))), 2)

    def test_image_and_junk(self):
        frames = media.load_frames(make_jpeg())
        self.assertEqual((len(frames), frames[0].seconds, frames[0].image.size), (1, None, (768, 432)))
        for junk in (b"not media", make_jpeg()[:400]):
            with self.assertRaises(ValueError):
                media.load_frames(junk)


class StorageTest(unittest.TestCase):
    def test_frames_are_stored_as_jpeg_without_metadata(self):
        exif = Image.Exif()
        exif[0x010E] = "where I live"
        jpeg = io.BytesIO()
        Image.new("RGB", (40, 30), "red").save(jpeg, "JPEG", exif=exif)
        frames = {"jpeg": jpeg.getvalue(), "rgb": bytes(40 * 30 * 3), "rgba": bytes(40 * 30 * 4)}
        for pixel_format, data in frames.items():
            s3 = mock.Mock()
            with mock.patch.object(storage, "_s3", return_value=s3), \
                    mock.patch.dict(os.environ, {"S3_ML_BUCKET_NAME": "bucket"}):
                key = storage.upload_frame("abc", data, 40, 30, pixel_format)
            sent = s3.put_object.call_args.kwargs
            self.assertEqual((key, sent["Key"], sent["Bucket"]),
                             ("chefnex_image/abc.jpg", "chefnex_image/abc.jpg", "bucket"))
            image = Image.open(io.BytesIO(sent["Body"]))
            self.assertEqual((image.format, image.size, len(image.getexif())), ("JPEG", (40, 30), 0))


class ImageFeedbackTest(unittest.TestCase):
    def test_request(self):
        vote = ImageFeedbackRequest.model_validate({"frame_id": "a", "rating": "-1", "reason": "new one"})
        self.assertEqual((vote.item_id, vote.rating, vote.reason), (None, -1, None))
        vote = ImageFeedbackRequest(frame_id="a", item_id=2, rating=1, reason="wrong_box")
        self.assertEqual((vote.item_id, vote.rating, vote.reason), (2, 1, "wrong_box"))
        for rating in (0, 2, None, "x"):
            with self.assertRaises(ValueError):
                ImageFeedbackRequest(frame_id="a", rating=rating)


class UnitTest(unittest.TestCase):
    def test_loose_catalog_matches_are_ignored(self):
        def trusted(kind, confidence):
            return bool(IngredientGenerator._trusted({"match_type": kind, "confidence": confidence}))

        self.assertTrue(trusted("exact", 0.5))
        self.assertTrue(trusted("semantic", 0.876))
        self.assertFalse(trusted("semantic", 0.864))
        self.assertEqual(IngredientGenerator._trusted(None), {})

    def test_timer_written_into_the_step_text(self):
        for text, clean in {
            # Real Qwen replies.
            'Season chicken, then bake at 375°F for 20 minutes, timer: {"hours": 0, "minutes": 20, "seconds": 0}.':
                "Season chicken, then bake at 375°F for 20 minutes.",
            "Chop the garlic finely.": "Chop the garlic finely.",
            # Variations on them.
            'Boil for 10 minutes. "timer": {"minutes": 10} Then drain.': "Boil for 10 minutes. Then drain.",
            "Serve warm (timer: null)": "Serve warm.",
            "Set a timer: it burns quickly.": "Set a timer: it burns quickly.",
        }.items():
            self.assertEqual(StepsGenerator._clean(text), clean)

    def test_time_in_step_text(self):
        for text, seconds in {
            "Simmer on low heat, stirring now and then, for 20 minutes.": 1200,
            "Boil for 8-10 minutes until al dente.": 480,
            "Bake for 1 hour and 30 minutes at 350°F.": 5400,
            "Microwave for 45 sec.": 45,
            "Rest a 15-minute dough.": 900,
            "Cook to 165°F.": 0,
            "Fry for 3 minutes per side.": 0,
            "Stir every 5 minutes.": 0,
            "Boil for 10 minutes, then rest for 5 minutes.": 0,
            "Chill for 1 1/2 hours.": 0,
        }.items():
            self.assertEqual(_seconds_in(text), seconds, text)

    def test_units(self):
        for given, expected in {
            (1, "cups"): (240, "ml"), (2, "cloves"): ("2 cloves", ""), (3, "pieces"): (3, "piece"),
            (0.5, "KG"): (0.5, "kg"), (None, "g"): (None, ""),
        }.items():
            self.assertEqual(_to_app_unit(*given), expected)


if __name__ == "__main__":
    unittest.main()
