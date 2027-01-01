"""
Chat tests. The model, the database and the embeddings are faked, so this needs no AWS,
no GPU and no network, and runs in seconds:

    python -m unittest tests.test_chat -v

For the real model, see tests/live_chat.py.
"""
import asyncio
import importlib
import io
import json
import re
import sys
import threading
import types
import unittest
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest import mock

from PIL import Image

# These packages load the camera models when imported. Stand in for their __init__ only.
ROOT = Path(__file__).resolve().parent.parent
for _name in ("image", "ingredient"):
    _package = types.ModuleType(f"agents.{_name}")
    _package.__path__ = [str(ROOT / "agents" / _name)]
    sys.modules.setdefault(f"agents.{_name}", _package)

from agents.chat import ChatAgent, ChatError, ChatStore
from agents.cart.agent import CartAgent, line_price
from agents.cart.store import CartStore
from agents.chat.agent import (
    CHATTING, DAILY_LIMIT, HISTORY, KEEP, MAX_ROUNDS, MAX_TEXT, STEERING, SUMMARIZE_AT, SYSTEM)
from agents.chat.ids import IdFilter, without_ids
from agents.context.allergens import matches, resolve
from agents.credit.agent import CreditAgent
from agents.help.agent import HelpAgent
from agents.help.articles import ARTICLES
from agents.image import media
from agents.image.agent import ImageAgent
from agents.meal_plan.agent import MealPlanAgent
from agents.memory.agent import MemoryAgent
from agents.post.agent import PostAgent, amount, health_notes
from agents.post.store import PostStore, _card, _category, _video, nutrition_data
from agents.recipe.agent import RecipeAgent, to_row
from agents.registry import FIELD_AGENTS, build_agents
from agents.users.agent import UsersAgent
from services.speech import SAMPLE_RATE, SpeechError, Transcriber, decode_audio, is_silent
from services import chat_media
from services.voice import Sentences, Speaker, speakable
from schemas import Cart, FeedCard
from sockets.chat_socket import register_chat


# -------------------------------------------------------------------- fakes
def says(*chunks, stop="end_turn"):
    """One model reply made of text, as Bedrock streams it."""
    return [{"messageStart": {"role": "assistant"}},
            *({"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": c}}} for c in chunks),
            {"contentBlockStop": {"contentBlockIndex": 0}},
            {"messageStop": {"stopReason": stop}},
            {"metadata": {"usage": {"inputTokens": 10, "outputTokens": 5}}}]


def uses(*calls, text=""):
    """One model reply that calls tools: (name, input). A str input is sent as raw JSON."""
    events = []
    if text:
        events.append({"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": text}}})
    for index, (name, args) in enumerate(calls, 1):
        raw = args if isinstance(args, str) else json.dumps(args)
        events.append({"contentBlockStart": {"contentBlockIndex": index, "start": {
            "toolUse": {"toolUseId": f"call-{index}", "name": name}}}})
        for piece in (raw[:7], raw[7:]):  # arguments arrive in pieces
            events.append({"contentBlockDelta": {"contentBlockIndex": index,
                                                 "delta": {"toolUse": {"input": piece}}}})
    return events + [{"messageStop": {"stopReason": "tool_use"}},
                     {"metadata": {"usage": {"inputTokens": 10, "outputTokens": 5}}}]


class FakeBedrock:
    def __init__(self, *replies):
        self.replies = list(replies)
        self.requests = []

    def converse_stream(self, **request):
        self.requests.append(json.loads(json.dumps(request, default=repr)))  # a copy: messages keep growing
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return {"stream": iter(reply)}


class FakeStore:
    def __init__(self):
        self.owners = {}      # conversation id -> sub
        self.titles = {}
        self.messages = []    # (conversation id, role, content, metadata)
        self.facts, self.posts, self.searches, self.recipes = [], [], [], []
        self.cart_list, self.trending, self.summaries = [], [], {}
        self.active = None
        self.today = 0

    def messages_today(self, sub):
        return self.today

    def open_conversation(self, sub, conversation_id, title):
        if conversation_id:
            if self.owners.get(conversation_id) != sub:
                return None
            return {"id": conversation_id, "active_post_id": self.active,
                    "summary": self.summaries.get(conversation_id)}
        conversation_id = f"c{len(self.owners) + 1}"
        self.owners[conversation_id] = sub
        self.titles[conversation_id] = title
        return {"id": conversation_id, "summary": None, "active_post_id": None}

    def add_message(self, conversation_id, role, content, metadata=None):
        self.messages.append((conversation_id, role, content, metadata))
        return f"m{len(self.messages)}"

    def history(self, conversation_id, limit):
        return [{"id": f"m{i}", "role": m[1], "content": m[2], "metadata": m[3]}
                for i, m in enumerate(self.messages, 1) if m[0] == conversation_id][-limit:]

    def summary(self, conversation_id):
        return self.summaries.get(conversation_id)

    def save_summary(self, conversation_id, summary, last_message_id):
        self.summaries[conversation_id] = summary
        self.summarized_to = last_message_id

    def visible_post(self, sub, post_id):
        return next(({"id": p["id"], "dish_name": p["dish_name"]} for p in self.posts
                     if p["id"] == post_id), None)

    def set_active_post(self, conversation_id, post_id):
        self.active = post_id

    # CartStore
    new_ingredients = ()

    def create_ingredient(self, name):
        self.new_ingredients = [*self.new_ingredients, name]
        return 9000 + len(self.new_ingredients)

    def create(self, sub, name, items):
        self.cart_list = [*self.cart_list, {"id": len(self.cart_list) + 1, "name": name, "items": []}]
        self.add(sub, len(self.cart_list), items)
        return len(self.cart_list)

    def add(self, sub, cart_id, items):
        cart = next(c for c in self.cart_list if c["id"] == cart_id)
        there = {i["ingredient_id"] for i in cart["items"]}
        new = [{**i, "checked": False, "ingredient": {"name": "x"}} for i in items
               if i["ingredient_id"] not in there]
        cart["items"] += new
        return {i["ingredient_id"] for i in new}

    def rename(self, sub, cart_id, name):
        self.cart_list = [{**c, "name": name} if c["id"] == cart_id else c for c in self.cart_list]
        return True

    def delete(self, sub, cart_id):
        self.cart_list = [c for c in self.cart_list if c["id"] != cart_id]
        return True

    # PostStore
    def trending_posts(self, sub, tags, terms, diets, limit=5):
        return self.trending[:limit]

    def posts_by_ids(self, sub, ids, tags, terms, diets, limit=5):
        return [p for i in ids for p in self.posts if p["id"] == i][:limit]

    def cards(self, sub, ids):
        return {p["id"]: feed_card(p) for p in self.posts + self.trending if p["id"] in ids}

    def full_post(self, sub, post_id):
        found = next((p for p in self.posts if p["id"] == post_id), None)
        return found and {
            "card": feed_card(found), "dish_name": found["dish_name"], "description": "Quick.",
            "difficulty": "Easy", "ingredients": found["ingredients"],
            "steps": [{"step_number": 1, "description": "Cook the chicken to 74 C."}],
            "nutrition": nutrition_data({"servings": 2, "calories_per_serving": 480}),
            "dietary": {"vegan": False}, "profile_name": "ada", "action_counts": {}}

    def memory(self, sub):
        return [dict(f) for f in self.facts]

    def remember(self, sub, kind, value):
        fact = {"kind": kind, "value": value}
        if fact in self.facts:
            return None
        self.facts.append(fact)
        return f"f{len(self.facts)}"

    def search_posts(self, sub, vector, tags, terms, diets, limit=5):
        self.searches.append({"sub": sub, "vector": vector, "tags": tags, "terms": terms,
                              "diets": diets})
        return self.posts

    def carts(self, sub):
        return self.cart_list

    def add_recipe(self, sub, message_id, recipe):
        self.recipes.append((sub, message_id, recipe))
        return f"r{len(self.recipes)}"


class FakePlan:
    """MealPlanStore, in memory. It names posts and carts by what the other fakes have."""

    def __init__(self, store):
        self.store, self.zone, self.slots = store, "America/New_York", {}

    def timezone(self, sub):
        return self.zone

    def ingredients(self, ids):
        return {i: price for i, price in {57: Decimal("3.10"), 249: None}.items() if i in ids}

    def save(self, sub, meals):
        for m in meals:
            slot = self.slots.setdefault((m["date"].isoformat(), m["meal"]), {})
            slot.update({k: m[k] for k in ("post_id", "cart_id", "note") if m[k] is not None})

    def remove(self, sub, day, meal, what):
        if what == "everything":
            del self.slots[day.isoformat(), meal]
        else:
            self.slots[day.isoformat(), meal].pop({"note": "note"}.get(what, f"{what}_id"))

    def plan(self, sub, dates):
        days = {}
        for (day, meal), slot in self.slots.items():
            if day not in {d.isoformat() for d in dates}:
                continue
            post = next((p for p in self.store.posts if p["id"] == slot.get("post_id")), None)
            cart = next((c for c in self.store.cart_list if c["id"] == slot.get("cart_id")), None)
            days.setdefault(day, {"id": 1, "date": day, "note": None, "slots": []})["slots"].append({
                "id": 1, "meal_type": meal, "note": slot.get("note"),
                "post": post and {"post_id": post["id"], "dish_name": post["dish_name"]},
                "cart": cart and {"cart_id": cart["id"], "name": cart["name"]}})
        return list(days.values())


def feed_card(p):
    return FeedCard(post_id=p["id"], user_sub="ada", profile_name="ada", dietary={}, info={
        "dish_name": p["dish_name"], "dish_media_url": p["image_url"]}).model_dump(mode="json")


def post(id=1, name="Chicken pasta", unknown=False, **extra):
    return {"id": id, "dish_name": name, "description": "Quick and easy.", "difficulty": "Easy",
            "image_url": "https://ok.test/a.jpg", "ingredients": [{"name": "chicken"}],
            "has_unknown": unknown, "similarity": 0.812, **extra}


def recipe_fields(ingredients=("chicken", "rice"), steps=3, **dietary):
    return {"description": "Warm and filling.",
            "ingredients": [{"name": n, "quantity": 1, "unit": "piece"} for n in ingredients],
            "steps": [{"step_number": i + 1, "description": "Stir."} for i in range(steps)],
            "nutrition": {"servings": 2, "per_serving": {"calories": 500, "protein_g": 30}},
            "dietary": dietary}


CATALOG = {
    "rice": {"ingredient_id": 249, "name": "Rice", "price": Decimal("1.93")},
    "chicken": {"ingredient_id": 57, "name": "Chicken", "price": Decimal("3.10")},
}


def item(name, quantity=100, unit="g", guess=2):
    return {"name": name, "quantity": quantity, "unit": unit, "price_per_100g": guess}


def jpeg(size=(1600, 900)):
    buffer = io.BytesIO()
    Image.new("RGB", size, "red").save(buffer, "JPEG")
    return buffer.getvalue()


class IdTests(unittest.TestCase):
    def test_ids_are_taken_out_however_the_text_arrives(self):
        for text, expected in (
                ("Pizza \U0001f355 (id 49388), a classic", "Pizza \U0001f355, a classic"),
                ("Two: A (ID: 1) and B [post_id 2].", "Two: A and B."),
                ("Both (ids 1, 2 and 3) fit (#4)", "Both fit"),
                ("See [Jollof](post:12) (about 10 minutes)", "See [Jollof](post:12) (about 10 minutes)"),
                ("Bake (ideally 20 min) at 200 (i", "Bake (ideally 20 min) at 200 (i")):
            self.assertEqual(without_ids(text), expected)
            for size in (1, 3, 7, 100):
                held = IdFilter()
                out = "".join(held.add(text[i:i + size]) for i in range(0, len(text), size))
                self.assertEqual(out + held.finish(), expected)


class TappedPostTests(unittest.TestCase):
    def test_a_tapped_post_is_the_choice(self):
        post = {"id": 2, "dish_name": "Pizza "}
        history = [{"role": "assistant", "content": "Which?", "metadata": {"posts": [{"id": 1}, {"id": 2}]}},
                   {"role": "user", "content": "I'll go with Pizza"}]
        notes = lambda rows, tapped: "".join(ChatAgent._notes(rows, None, post, tapped))
        self.assertIn("answered by tapping", notes(history, True))
        self.assertNotIn("answered by tapping", notes(history, False))
        self.assertIn("has open", notes(history[1:], True))     # it was never shown, so only open


# ------------------------------------------------------------------- one turn
class ChatCase(unittest.TestCase):
    def setUp(self):
        self.store = FakeStore()
        self.plan = FakePlan(self.store)
        self.write_recipe = mock.Mock(return_value=("Chicken rice", recipe_fields()))
        self.embed = mock.Mock(return_value=[0.1, 0.2])
        self.find_prices = mock.Mock(side_effect=lambda names: {
            n: CATALOG.get(n, {}) for n in names})
        self.write_field = mock.Mock(side_effect=lambda request, field: recipe_fields()[field])
        self.events = []
        patch = mock.patch("builtins.print")
        self.print = patch.start()
        self.addCleanup(patch.stop)

    def chat(self, text, *replies, conversation_id=None, sub="ann", media=None,
             post_id=None):
        self.events = []
        self.bedrock = FakeBedrock(*replies)
        return self.agent().run(sub, text, conversation_id,
                                lambda e, d: self.events.append((e, d)), media, post_id)

    media_files = None

    def agent(self):
        posts = PostAgent(self.store, self.embed, self.find_prices)
        carts = CartAgent(self.store, self.find_prices)
        return ChatAgent(self.store, [
            posts, RecipeAgent(self.store, self.write_recipe),
            *(agent(self.store, self.write_field) for agent in FIELD_AGENTS),
            ImageAgent(posts, lambda image: [2, 1]), carts, MealPlanAgent(self.plan, posts, carts),
            CreditAgent(self.store), UsersAgent(self.store), HelpAgent(), MemoryAgent(self.store),
        ], client=self.bedrock, media_files=self.media_files)

    def result(self):
        return self.tool_results()[0]["content"][0]["json"]

    def names(self):
        return [name for name, _ in self.events]

    def sent(self, name):
        return [data for event, data in self.events if event == name]

    def shown(self):
        return "".join(d["text"] for d in self.sent("chat_token"))

    def tool_results(self, request=-1):
        """What the model was told by the tools, in its nth request."""
        return [b["toolResult"] for b in self.bedrock.requests[request]["messages"][-1]["content"]]


class MealPlanTest(ChatCase):
    def setUp(self):
        super().setUp()
        self.today = MealPlanAgent(self.plan, None, None)._today("ann")
        self.day = (self.today + timedelta(1)).isoformat()
        self.store.posts = [
            post(1, "Jollof", ingredients=[{"id": 57, "name": "Chicken", "quantity": 500, "unit": "g"},
                                           {"id": 57, "name": "chicken", "quantity": "1", "unit": "kg"},
                                           {"name": "rice", "quantity": "2", "unit": "cups"},
                                           {"id": 99, "name": "Love", "quantity": "some", "unit": ""}]),
            post(2, "Toast"), post(3, "Stew")]

    def call(self, name, args):
        self.chat("go", uses((name, args)), says("ok"))
        return self.result()

    def meals(self, *meals, **more):
        return self.call("plan_meals", {"meals": [{"date": self.day, **m} for m in meals], **more})

    def test_the_model_knows_the_date_where_the_user_is(self):
        for zone in ("Pacific/Kiritimati", "Pacific/Pago_Pago"):    # never the same day
            self.plan.zone = zone
            self.chat("hey", says("Hi"))
            today = MealPlanAgent(self.plan, None, None)._today("ann")
            self.assertIn(f"today is {today:%A} {today.isoformat()}", self.bedrock.requests[0]["system"][0]["text"])
        for zone in (None, "Nowhere/Land", "../etc"):
            self.plan.zone = zone
            self.assertEqual(MealPlanAgent(self.plan, None, None)._today("ann"), datetime.now(UTC).date())

    def test_a_reply_does_not_depend_on_the_date(self):
        self.plan.timezone = mock.Mock(side_effect=RuntimeError("database"))
        self.chat("hey", says("Hi"))
        self.assertEqual(self.shown(), "Hi")

    def test_a_whole_day_in_one_call(self):
        found = self.call("suggest_meals", {"meals": [
            {"meal": "breakfast", "query": "toast"}, {"meal": "dinner", "query": "stew"}]})
        self.assertEqual([[p["id"] for p in m["posts"]] for m in found["meals"]], [[1, 2], [3]])
        result = self.meals({"meal": "breakfast", "post_id": 2}, {"meal": "dinner", "post_id": 3})
        self.assertTrue(result["saved"])
        self.assertEqual(self.sent("chat_meal_plan")[0]["days"][0]["date"], self.day)
        self.assertEqual({k[1]: v["post_id"] for k, v in self.plan.slots.items()}, {"breakfast": 2, "dinner": 3})

    def test_nothing_planned_is_replaced_unasked(self):
        self.meals({"meal": "lunch", "post_id": 1})
        refused = self.meals({"meal": "lunch", "post_id": 2}, {"meal": "dinner", "post_id": 3})
        self.assertIn("has Jollof", refused["error"])
        self.assertEqual([s["post_id"] for s in self.plan.slots.values()], [1])
        self.assertTrue(self.meals({"meal": "lunch", "post_id": 1, "note": "Extra spicy"})["saved"])
        self.assertTrue(self.meals({"meal": "lunch", "post_id": 2}, replace=True)["saved"])
        self.assertEqual(self.plan.slots[self.day, "lunch"], {"post_id": 2, "note": "Extra spicy"})

    def test_a_new_cart_has_what_the_planned_post_needs(self):
        self.meals({"meal": "dinner", "post_id": 1})
        result = self.meals({"meal": "dinner", "new_cart": True})
        self.assertEqual(result["new_carts"], ["Jollof"])
        self.assertIn("already had Jollof", result["only_added_to"][0])
        self.assertEqual(self.plan.slots[self.day, "dinner"], {"post_id": 1, "cart_id": 1})
        lines = {i["ingredient_id"]: (i["quantity"], i["unit"], i["price"]) for i in self.store.cart_list[0]["items"]}
        self.assertEqual(lines, {57: (1500, "g", 46.5), 249: (480, "ml", 9.26), 9001: (1, "piece", None)})
        self.assertEqual(self.store.new_ingredients, ["love"])
        # the same dish on another day gets its own, with its own name
        other = (self.today + timedelta(2)).isoformat()
        self.meals({"meal": "dinner", "date": other, "post_id": 1, "new_cart": True})
        self.assertEqual([c["name"] for c in self.store.cart_list], ["Jollof", "Jollof 2"])

    def test_one_cart_for_all_of_them(self):
        result = self.meals({"meal": "lunch", "post_id": 1, "new_cart": True},
                            {"meal": "dinner", "post_id": 2, "new_cart": True}, one_cart=True)
        day = date.fromisoformat(self.day)
        self.assertEqual(result["new_carts"], [f"Meals {day:%b} {day.day}"])
        self.assertEqual({s["cart_id"] for s in self.plan.slots.values()}, {1})

    def test_a_cart_they_have(self):
        self.store.cart_list = [{"id": 8, "name": "Weekly shop", "items": []}]
        self.meals({"meal": "lunch", "post_id": 1, "cart": "weekly"})
        self.assertEqual(self.plan.slots[self.day, "lunch"], {"post_id": 1, "cart_id": 8})
        self.assertIn("0 carts match", self.meals({"meal": "dinner", "cart": "party"})["error"])

    def test_no_cart_is_left_when_the_plan_fails(self):
        self.plan.save = mock.Mock(side_effect=RuntimeError("database"))
        self.assertIn("not working", self.meals({"meal": "lunch", "post_id": 1, "new_cart": True})["error"])
        self.assertEqual(self.store.cart_list, [])

    def test_what_is_refused(self):
        yesterday = (self.today - timedelta(1)).isoformat()
        for meal, why in (({"meal": "lunch"}, "needs a post_id"), ({"meal": "brunch", "post_id": 1}, "must be one of"),
                          ({"meal": "lunch", "post_id": 77}, "no post 77"),
                          ({"meal": "lunch", "new_cart": True}, "no post to make"),
                          ({"meal": "lunch", "post_id": 1, "date": "2027-02-30"}, "real date"),
                          ({"meal": "lunch", "post_id": 1, "date": yesterday}, "not from today"),
                          ({"meal": "lunch", "post_id": 1, "cart": "a", "new_cart": True}, "not both")):
            self.assertIn(why, self.meals(meal)["error"])
        self.assertIn("twice", self.meals({"meal": "lunch", "post_id": 1}, {"meal": "lunch", "post_id": 2})["error"])
        self.assertIn("1 to", self.call("plan_meals", {"meals": "all"})["error"])
        self.assertEqual(self.plan.slots, {})

    def test_warns_about_an_allergy(self):
        self.store.facts = [{"kind": "allergy", "value": "chicken"}]
        self.assertEqual(self.meals({"meal": "lunch", "post_id": 1})["allergen_warning"], {"Jollof": ["chicken"]})

    def test_reading_and_removing(self):
        self.assertIn("nothing is planned", self.call("get_meal_plan", {})["note"])
        self.assertEqual(self.sent("chat_meal_plan"), [])
        self.meals({"meal": "lunch", "post_id": 1, "note": "Spicy"})
        self.assertEqual(self.call("get_meal_plan", {})["planned"][0]["meals"][0]["dish"], "Jollof")
        self.call("remove_from_plan", {"date": self.day, "meal": "lunch", "what": "note"})
        self.assertEqual(self.plan.slots[self.day, "lunch"], {"post_id": 1})
        self.assertIn("no such thing", self.call(
            "remove_from_plan", {"date": self.day, "meal": "lunch", "what": "cart"})["error"])
        self.call("remove_from_plan", {"date": self.day, "meal": "lunch", "what": "everything"})
        self.assertEqual(self.plan.slots, {})

    def test_two_changes_in_one_reply_show_the_day_once(self):
        first, second = ({"meals": [{"date": self.day, "meal": "lunch", "post_id": 1}]},
                         {"meals": [{"date": self.day, "meal": "lunch", "new_cart": True}]})
        self.chat("go", uses(("plan_meals", first)), uses(("plan_meals", second)), says("ok"))
        self.assertEqual([d["days"][0]["slots"][0]["cart"]["name"] for d in self.sent("chat_meal_plan")], ["Jollof"])


class TurnTest(ChatCase):
    def test_greeting_is_answered_without_tools(self):
        done = self.chat("  hey  ", says("Hey ", "there!"))
        self.assertEqual(self.names(), ["chat_started", "chat_token", "chat_token", "chat_done"])
        self.assertEqual(self.shown(), "Hey there!")
        self.assertEqual(done, {"conversation_id": "c1", "message_id": "m2"})
        self.assertEqual(self.sent("chat_done"), [done])
        self.assertEqual([m[1:3] for m in self.store.messages],
                         [("user", "hey"), ("assistant", "Hey there!")])

    def test_bad_messages_never_reach_the_model_or_the_database(self):
        for text, code in {"": "empty_message", " \n ": "empty_message",
                           "x" * (MAX_TEXT + 1): "message_too_long"}.items():
            with self.assertRaises(ChatError) as caught:
                self.chat(text)
            self.assertEqual(str(caught.exception), code)
        self.assertEqual((self.store.messages, self.events), ([], []))

    def test_longest_allowed_message(self):
        self.chat("x" * MAX_TEXT, says("ok"))
        self.assertEqual(self.shown(), "ok")

    def test_daily_limit(self):
        self.store.today = DAILY_LIMIT - 1
        self.chat("hey", says("Hi"))
        self.store.today = DAILY_LIMIT
        with self.assertRaisesRegex(ChatError, "daily_limit"):
            self.chat("hey", says("Hi"))
        self.assertEqual(self.bedrock.requests, [])

    def test_follow_up_sees_the_earlier_messages(self):
        done = self.chat("I have chicken", says("Nice."))
        self.chat("and rice", says("Fried rice!"), conversation_id=done["conversation_id"])
        self.assertEqual([(m["role"], m["content"][0]["text"])
                          for m in self.bedrock.requests[0]["messages"]],
                         [("user", "I have chicken"), ("assistant", "Nice."), ("user", "and rice")])

    def test_new_conversation_starts_empty(self):
        self.chat("I have chicken", says("Nice."))
        self.chat("hey", says("Hi"))
        self.assertEqual(len(self.bedrock.requests[0]["messages"]), 1)

    def test_someone_elses_conversation_is_refused(self):
        done = self.chat("my secret recipe", says("ok"))
        with self.assertRaisesRegex(ChatError, "conversation_not_found"):
            self.chat("show me", says("no"), conversation_id=done["conversation_id"], sub="bob")
        self.assertEqual(self.bedrock.requests, [])
        self.assertEqual(len(self.store.messages), 2)

    def test_long_conversation_is_cut_and_still_starts_with_the_user(self):
        conversation = self.chat("0", says("a"))["conversation_id"]
        for i in range(1, HISTORY // 2 + 3):
            self.chat(str(i), says("a"), conversation_id=conversation)
        messages = self.bedrock.requests[0]["messages"]
        self.assertLessEqual(len(messages), HISTORY)
        self.assertEqual([m["role"] for m in messages],
                         ["user", "assistant"] * (len(messages) // 2) + ["user"])

    def test_chat_continues_after_the_model_failed(self):
        with self.assertRaises(RuntimeError):
            self.chat("first", RuntimeError("bedrock down"))
        self.assertNotIn("chat_done", self.names())
        self.chat("second", says("Hi"), conversation_id="c1")
        # Two user messages in a row would be rejected by Bedrock, so they are joined.
        self.assertEqual(self.bedrock.requests[0]["messages"],
                         [{"role": "user", "content": [{"text": "first\n\nsecond"}]}])

    def test_empty_reply_becomes_an_apology(self):
        self.chat("hey", says())
        self.assertIn("Sorry", self.shown())
        self.assertEqual(self.store.messages[-1][2], self.shown())

    def test_model_that_never_stops_calling_tools(self):
        self.chat("hey", *[uses(("search_posts", {"query": "x"}))] * MAX_ROUNDS)
        self.assertEqual(len(self.bedrock.requests), MAX_ROUNDS)
        self.assertIn("I got stuck", self.shown())
        self.assertIn("chat_done", self.names())

    def test_saved_reply_is_exactly_what_was_shown(self):
        self.chat("chicken?", uses(("search_posts", {"query": "chicken"}), text="Let me look."),
                  says("Found one."))
        self.assertEqual(self.shown(), "Let me look.\n\nFound one.")
        _, role, content, metadata = self.store.messages[-1]
        self.assertEqual((role, content), ("assistant", self.shown()))
        self.assertEqual(metadata["usage"], {"inputTokens": 20, "outputTokens": 10})
        self.assertEqual(metadata["tools"], ["search_posts"])

    def test_known_facts_are_given_to_the_model(self):
        self.store.facts = [{"kind": "diet", "value": "vegan"}]
        self.chat("hey", says("Hi"))
        self.assertIn('{"kind": "diet", "value": "vegan"}',
                      self.bedrock.requests[0]["system"][0]["text"])


    def test_small_talk_moves_to_food_from_the_third_message(self):
        conversation = None
        for note in (CHATTING, CHATTING, STEERING, STEERING):
            conversation = self.chat("hi", says("Hey!"), conversation_id=conversation)["conversation_id"]
            system = self.bedrock.requests[0]["system"][0]["text"]
            self.assertEqual([n for n in (CHATTING, STEERING) if n in system], [note])

    def test_model_is_told_which_tools_it_used_earlier(self):
        conversation = self.chat("dinner?", uses(("search_posts", {"query": "a"})),
                                 says("Jollof."))["conversation_id"]
        self.assertNotIn("Earlier in this conversation",
                         self.bedrock.requests[0]["system"][0]["text"])
        self.chat("thanks", says("Enjoy!"), conversation_id=conversation)
        self.assertIn("you called these tools: search_posts.",
                      self.bedrock.requests[0]["system"][0]["text"])


# --------------------------------------------------------------- photo and video
class MediaTest(ChatCase):
    def content(self):
        return self.bedrock.requests[0]["messages"][-1]["content"]

    def test_photo_is_shown_to_the_model_before_the_question(self):
        self.chat("how do I make this?", says("That is jollof."), media=jpeg())
        picture, text = self.content()
        self.assertEqual(picture["image"]["format"], "jpeg")
        self.assertEqual(text, {"text": "how do I make this?"})
        self.assertEqual(self.store.messages[0][3], {"media": "photo"})

    def test_photo_without_text(self):
        self.chat("", says("That is jollof."), media=jpeg())
        self.assertEqual(self.store.messages[0][2], "(photo)")

    def test_video_url_is_shown_as_frames_in_order(self):
        frames = [media.Frame(Image.new("RGB", (64, 64)), s) for s in (0.5, 1.5)]
        url = "https://ok.test/a.mp4"
        with mock.patch.object(media, "load_media", return_value=frames) as load:
            self.chat("how do I make this?", says("Like so."), media=url)
        load.assert_called_once_with(url)
        self.assertEqual([b.get("text") for b in self.content()],
                         ["Video frame at 0.5s:", None, "Video frame at 1.5s:", None,
                          "how do I make this?"])
        self.assertEqual(self.store.messages[0][3], {"media": "video", "media_url": url})

    def test_media_is_kept_for_when_the_chat_is_reopened(self):
        files = self.media_files = mock.Mock()
        files.save.return_value = "ann/ai_messages/1.jpg"
        self.chat("what is it?", says("Jollof."), media=jpeg())
        self.assertEqual(files.save.call_args.args[::2], ("ann", "photo"))
        self.assertEqual(self.store.messages[0][3], {"media": "photo", "media_key": "ann/ai_messages/1.jpg"})

    def test_reply_survives_when_media_cannot_be_saved(self):
        self.media_files = mock.Mock()
        self.media_files.save.side_effect = RuntimeError("s3")
        with mock.patch("builtins.print"):
            self.chat("what is it?", says("Jollof."), media=jpeg())
        self.assertEqual(self.store.messages[0][3], {"media": "photo"})
        self.assertEqual(self.store.messages[-1][2], "Jollof.")

    def test_iphone_photo_is_read_whole(self):
        # Seen live: read as a video, a HEIC photo gave only one 512 px tile of itself.
        buffer = io.BytesIO()
        Image.new("RGB", (1600, 1200), "red").save(buffer, "HEIF")
        frame, = media.load_frames(buffer.getvalue())
        self.assertEqual((frame.image.size, frame.seconds), ((768, 576), None))

    def test_bad_media_is_refused_before_anything_is_saved(self):
        with mock.patch.dict("os.environ", {"MEDIA_ALLOWED_HOSTS": "ok.test"}):
            for bad in (b"not a picture", jpeg()[:200], "https://evil.test/a.jpg",
                        "http://ok.test/a.jpg", "file:///etc/passwd", "private/key.jpg"):
                with self.subTest(media=bad), self.assertRaisesRegex(ChatError, "bad_media"):
                    self.chat("what is this?", media=bad)
        self.assertEqual((self.store.messages, self.bedrock.requests), ([], []))

    def test_later_messages_know_there_was_a_photo(self):
        conversation = self.chat("what is this?", says("Jollof."), media=jpeg())["conversation_id"]
        self.chat("what does it cost?", says("Let me see."), conversation_id=conversation)
        first = self.bedrock.requests[0]["messages"][0]["content"]
        self.assertEqual(len(first), 1)
        self.assertIn("attached a photo", first[0]["text"])


# ----------------------------------------------------------------------- cart
class CostTest(ChatCase):
    def cost(self, items, title="Chicken rice"):
        self.chat("what would it cost?", uses(("estimate_cost", {"title": title, "items": items})),
                  says("About that."))
        return self.tool_results()[0]

    def test_price_is_the_one_the_backend_would_give_a_cart_item(self):
        # calculateCartItemPrice in the backend's cart.ts
        for quantity, unit, price in ((100, "g", 3.1), (1, "kg", 31), (250, "ml", 7.75),
                                      (1, "lb", 14.06), (2, "piece", 6.2), (3, "", 9.3)):
            self.assertEqual(line_price(3.10, quantity, unit), price, unit)

    def test_catalog_price_wins_and_a_missing_one_is_estimated(self):
        result = self.cost([item("Chicken ", 500, guess=99), item("rice", 200, guess=99),
                            item("vodka", 60, guess=3)])["content"][0]["json"]
        self.assertEqual((result["total"], result["currency"]), (21.16, "USD"))
        self.assertEqual([i["estimated"] for i in result["items"]], [False, False, True])
        card, = self.sent("chat_cost")
        self.assertEqual([(i["ingredient_id"], i["price"]) for i in card["items"]],
                         [(57, 15.5), (249, 3.86), (None, 1.8)])

    def test_same_ingredient_twice_is_one_line(self):
        self.cost([item("rice"), item("Rice")])
        self.assertEqual([i["quantity"] for i in self.sent("chat_cost")[0]["items"]], [200])

    def test_bad_arguments(self):
        for items in (None, "rice", [], ["rice"], [item("")], [item(f"x{i}") for i in range(41)],
                      *([item("rice", q)] for q in (0, -3, "two", True, None)),
                      [item("rice", unit="cup")], [item("vodka", guess=None)], [item("vodka", guess=-1)]):
            with self.subTest(items=items):
                self.assertEqual(self.cost(items)["status"], "error")
                self.assertNotIn("chat_cost", self.names())

    def write(self, tool, args):
        self.chat("do it", uses((tool, args)), says("Done."))
        return self.result()

    def test_create_cart_saves_all_items_at_once(self):
        result = self.write("create_cart", {"name": " Vodka  pasta ", "items": [
            item("rice", 200), item("vodka", 60, guess=3)]})
        saved, = self.store.cart_list
        self.assertEqual((saved["name"], [i["price"] for i in saved["items"]]), ("Vodka pasta", [3.86, 1.8]))
        self.assertEqual((result["prices_you_estimated"], self.store.new_ingredients), (["vodka"], ["vodka"]))
        self.assertEqual(self.sent("chat_cart")[0]["cart"], saved)

    def test_two_names_for_one_ingredient_become_one_line(self):
        with mock.patch.dict(CATALOG, {"white rice": CATALOG["rice"]}):
            self.write("create_cart", {"name": "a", "items": [item("rice", 1, "kg"), item("white rice", 200)]})
        line, = self.store.cart_list[0]["items"]
        self.assertEqual((line["quantity"], line["unit"], line["price"]), (1200, "g", 23.16))

    def test_a_name_is_only_used_once(self):
        self.write("create_cart", {"name": "Party"})
        self.assertIn("already have", self.write("create_cart", {"name": "party"})["error"])
        self.assertEqual(len(self.store.cart_list), 1)

    def test_failed_cart_saves_and_shows_nothing(self):
        self.write("create_cart", {"name": "Party", "items": [item("rice", unit="cup")]})
        self.assertEqual((self.store.cart_list, list(self.store.new_ingredients)), ([], []))
        self.assertNotIn("chat_cart", self.names())

    def test_add_to_cart_leaves_what_is_there(self):
        self.write("create_cart", {"name": "Party", "items": [item("rice")]})
        result = self.write("add_to_cart", {"cart": "party", "items": [item("rice", 900), item("chicken")]})
        self.assertEqual(result["already_in_the_cart_and_not_changed"], ["rice"])
        self.assertEqual([i["quantity"] for i in self.store.cart_list[0]["items"]], [100, 100])

    def test_rename_cart(self):
        self.write("create_cart", {"name": "Vodka pasta", "items": [item("rice")]})
        self.write("create_cart", {"name": "Party"})
        self.assertIn("already have", self.write("rename_cart", {"cart": "vodka", "new_name": "party"})["error"])
        self.assertEqual(self.write("rename_cart", {"cart": "vodka pasta", "new_name": " Pasta "}),
                         {"renamed": "Vodka pasta", "to": "Pasta"})
        shown = self.sent("chat_cart")[0]["cart"]
        self.assertEqual((shown["name"], len(shown["items"])), ("Pasta", 1))
        self.assertEqual([c["name"] for c in self.store.cart_list], ["Pasta", "Party"])
        self.write("rename_cart", {"cart": "pasta", "new_name": "PASTA"})  # only the case changes
        self.assertEqual(self.store.cart_list[0]["name"], "PASTA")
        self.assertIn("required", self.write("rename_cart", {"cart": "pasta", "new_name": " "})["error"])

    def test_delete_needs_exactly_one_match(self):
        for name in ("Party food", "Party drinks", "Fun \U0001f6d2"):
            self.write("create_cart", {"name": name})
        for name in ("party", "", "zzz"):
            self.assertIn("Ask which one", self.write("delete_cart", {"cart": name})["error"])
        self.assertEqual(len(self.store.cart_list), 3)
        self.assertEqual(self.write("delete_cart", {"cart": "fun"}), {"deleted": "Fun \U0001f6d2", "items": 0})
        self.assertEqual([c["name"] for c in self.store.cart_list], ["Party food", "Party drinks"])
        self.assertIn("chat_cart_deleted", self.names())

    def test_allergen_in_a_cart_is_pointed_out(self):
        self.store.facts = [{"kind": "allergy", "value": "peanut"}]
        result = self.write("create_cart", {"name": "a", "items": [item("peanut butter")]})
        self.assertIn("allergen_warning", result)

    def test_cart(self):
        def row(cart, name, price, quantity=1):
            return {"cart_id": cart, "cart_name": f"List {cart}", "item_id": name and 9, "unit": "g",
                    "quantity": quantity, "checked": False, "price": price, "ingredient_id": 5,
                    "name": name, "normalized_name": name, "source": None, "category": None,
                    "media_url": None, "base_price": None}
        rows = [row(2, "Eggs", Decimal("7.84"), 4), row(2, "Bread", Decimal("2.92")),
                row(2, "Salt", None), row(1, None, None)]
        self.store.cart_list = CartStore(lambda sql, params: rows).carts("ann")
        self.chat("what's in my cart?", uses(("get_cart", {})), says("Eggs."))
        full, empty = self.result()["carts"]
        self.assertEqual((full["name"], full["total"], full["items_without_price"]),
                         ("List 2", 10.76, 1))
        self.assertEqual(empty["items"], [])
        shown = [Cart.model_validate(c) for c in self.sent("chat_carts")[0]["carts"]]
        self.assertEqual([c.num_ingredients for c in shown], [3, 0])


# --------------------------------------------------------------------- credit
class CreditTest(ChatCase):
    def setUp(self):
        super().setUp()
        self.store.balance = lambda sub: {"xp": 215, "bread": 90, "level": 3, "badge": 1}
        self.store.streak = lambda sub: {"current_streak": 2, "longest_streak": 8,
                                         "total_active_days": 12, "completed_today": False}
        self.store.milestones = lambda sub: [1, 3]
        self.store.in_review = lambda sub: 1
        self.store.actions = lambda sub: {"COOK_POST": 4}
        self.store.post_rewards = lambda sub: [{
            "post_id": 5, "dish_name": "Jollof", "credited_at": datetime(2026, 11, 6, tzinfo=UTC),
            "popup": {"xpDelta": 30, "breadDelta": 15, "milestone": None, "reward": None}}]

    def test_my_credits(self):
        self.chat("my credits?", uses(("get_my_credits", {})), says("Level 3."))
        card, = self.sent("chat_credits")
        self.assertEqual((card["xp"], card["xp_to_next_level"], card["posts_in_review"]), (215, 85, 1))
        self.assertEqual(card["recent_posts"][0]["xpDelta"], 30)
        # The 3 day reward was already paid once, so the next one is for 7 days.
        self.assertEqual((card["streak"]["next_milestone"], card["streak"]["next_reward"]),
                         (7, {"xp": 300, "bread": 400}))

    def test_how_to_earn(self):
        self.chat("how do I earn more?", uses(("get_reward_rules", {})), says("Cook!"))
        self.assertEqual(self.sent("chat_reward_rules")[0]["actions"]["COOK_POST"],
                         {"xp": 50, "bread": 25})


# ---------------------------------------------------------------------- users
class UsersTest(ChatCase):
    def test_leaderboard_marks_the_user(self):
        def entry(rank, sub):
            return {"sub": sub, "rank": rank, "profile_name": sub, "level": 3, "xp": 200,
                    "bread": 5, "badge": 1, "of": 40}
        self.store.leaderboard = mock.Mock(return_value=[entry(1, "bob"), entry(2, "ann")])
        self.chat("who is on top?", uses(("get_leaderboard", {"limit": 500})), says("Bob."))
        self.store.leaderboard.assert_called_once_with(20)
        self.assertEqual([u.get("is_the_user") for u in self.result()["users"]], [None, True])
        self.assertEqual([r["rank"] for r in self.sent("chat_leaderboard")[0]["rankings"]], [1, 2])

    def test_unknown_user_shows_no_card(self):
        self.store.find = lambda sub, name: []
        self.chat("rank of zed?", uses(("find_user", {"name": "@zed"})), says("Not found."))
        self.assertNotIn("chat_leaderboard", self.names())


# ----------------------------------------------------------------------- help
class HelpTest(ChatCase):
    def test_articles_reach_the_model_and_show_no_card(self):
        self.chat("how do I delete my post?",
                  uses(("get_app_help", {"topics": ["deleting_a_post", "nonsense"]})), says("Tap the trash."))
        self.assertEqual(self.result()["help"], {"deleting_a_post": list(ARTICLES["deleting_a_post"])})
        self.assertIn("Email", self.result()["contact_the_team"])
        self.assertIn("Replay tour", self.result()["see_it_in_the_app"])
        self.assertEqual([n for n in self.names() if n not in (
            "chat_started", "chat_status", "chat_token", "chat_done")], [])

    def test_unknown_topic_tells_the_model_which_ones_exist(self):
        self.chat("help", uses(("get_app_help", {"topics": ["wifi"]})), says("Hm."))
        self.assertEqual(self.tool_results()[0]["status"], "error")
        self.assertIn("making_a_post", self.result()["error"])

    def test_no_more_than_three_topics(self):
        self.chat("everything!", uses(("get_app_help", {"topics": list(ARTICLES)})), says("Ok."))
        self.assertEqual(len(self.result()["help"]), 3)

    def test_articles_never_name_the_app(self):
        self.assertNotIn("gomeal", json.dumps(ARTICLES).lower())


# ---------------------------------------------- nutrition, steps and the others
class FieldTest(ChatCase):
    def test_a_post_is_read_not_generated(self):
        self.store.posts = [post(1)]
        self.chat("calories?", uses(("get_nutrition", {"post_id": 1})), says("480."))
        self.write_field.assert_not_called()
        card, = self.sent("chat_recipe_part")
        self.assertEqual((card["field"], card["source"], card["data"]["per_serving"]["calories"]),
                         ("nutrition", "post", 480))

    def test_this_means_the_post_the_app_has_open(self):
        self.store.posts = [post(7)]
        self.chat("what are the steps?", uses(("get_steps", {})), says("One step."), post_id=7)
        self.assertEqual(self.sent("chat_recipe_part")[0]["post_id"], 7)
        self.assertIn('"dish_name": "Chicken pasta"', self.bedrock.requests[0]["system"][0]["text"])

    def test_a_dish_is_written_with_the_allergies_on_file(self):
        self.store.facts = [{"kind": "allergy", "value": "egg"}]
        self.chat("ingredients?", uses(("get_ingredients", {"dish": "Fried rice"})), says("Rice."))
        self.write_field.assert_called_once_with("Fried rice (no egg)", "ingredients")

    def test_generated_part_with_the_allergen_is_thrown_away(self):
        self.write_field.side_effect = None
        self.write_field.return_value = [{"name": "Peanut butter"}]
        self.chat("ingredients?", uses(("get_ingredients", {"dish": "Satay", "allergies": ["peanut"]})),
                  says("Sorry."))
        self.assertIn("Thrown away", self.result()["error"])
        self.assertNotIn("chat_recipe_part", self.names())

    def test_a_post_with_the_allergen_comes_with_a_warning(self):
        self.store.posts = [post(1, ingredients=[{"name": "Peanut butter"}])]
        self.chat("ingredients?", uses(("get_ingredients", {"post_id": 1, "allergies": ["peanut"]})),
                  says("Careful."))
        self.assertIn("peanut", self.result()["allergen_warning"])

    def test_the_next_message_knows_the_posts_and_the_open_one(self):
        # Seen live: "how many calories does it have?" went in circles, with no id to look up.
        self.store.posts = [post(1), post(2, "Jollof")]
        conversation = self.chat("dinner?", uses(("search_posts", {"query": "a"})),
                                 uses(("get_steps", {"post_id": 2})), says("Ok."))["conversation_id"]
        self.assertEqual(self.store.active, 2)
        self.chat("calories?", uses(("get_nutrition", {})), says("480."), conversation_id=conversation)
        self.assertIn('[{"id": 1, "dish_name": "Chicken pasta", "about": ""}, {"id": 2, "dish_name": "Jollof", "about": ""}]',
                      self.bedrock.requests[0]["system"][0]["text"])
        self.assertEqual(self.sent("chat_recipe_part")[0]["post_id"], 2)

    def test_missing_post_and_no_dish(self):
        for args in ({"post_id": 99}, {}):
            self.chat("calories?", uses(("get_nutrition", args)), says("Which dish?"))
            self.assertEqual(self.tool_results()[0]["status"], "error")


# --------------------------------------------------------------- search_posts
class SearchTest(ChatCase):
    def test_posts_are_shown_as_cards_after_the_text(self):
        self.store.posts = [post(1), post(2, "Jollof")]
        self.chat("what can I make with chicken?",
                  uses(("search_posts", {"query": "chicken"})), says("Two ideas."))
        self.assertEqual(self.names(),
                         ["chat_started", "chat_status", "chat_token", "chat_posts", "chat_done"])
        cards = self.sent("chat_posts")[0]["posts"]
        self.assertEqual({k: cards[0][k] for k in ("id", "dish_name", "image_url", "allergen_check")},
                         {"id": 1, "dish_name": "Chicken pasta", "image_url": "https://ok.test/a.jpg",
                          "allergen_check": "not_requested"})
        self.assertEqual(FeedCard.model_validate(cards[0]).post_id, 1)
        self.assertEqual([c["id"] for c in cards], [1, 2])
        self.assertEqual(self.store.messages[-1][3]["post_ids"], [1, 2])
        self.embed.assert_called_once_with("chicken")

    def test_nothing_found_shows_no_cards(self):
        self.chat("moon cheese?", uses(("search_posts", {"query": "moon"})), says("Nothing."))
        self.assertNotIn("chat_posts", self.names())
        self.assertEqual(self.tool_results()[0]["content"][0]["json"], {"posts": []})

    def test_same_post_found_twice_is_one_card(self):
        self.store.posts = [post(1)]
        self.chat("dinner?", uses(("search_posts", {"query": "a"}), ("search_posts", {"query": "b"})),
                  says("Here."))
        self.assertEqual(len(self.sent("chat_posts")[0]["posts"]), 1)
        self.assertEqual([r["toolUseId"] for r in self.tool_results()], ["call-1", "call-2"])

    def test_allergy_on_file_is_used_even_if_the_model_forgets_it(self):
        self.store.facts = [{"kind": "allergy", "value": "peanuts"}]
        self.chat("dinner?", uses(("search_posts", {"query": "noodles"})), says("Here."))
        self.assertEqual(self.store.searches[0]["tags"], ["peanut"])
        self.assertIn("satay", self.store.searches[0]["terms"])

    def test_allergy_mentioned_once_stays_for_the_whole_turn(self):
        self.chat("no shrimp please",
                  uses(("search_posts", {"query": "a", "allergies": ["shrimp"]})),
                  uses(("search_posts", {"query": "b"})), says("Here."))
        self.assertEqual([s["tags"] for s in self.store.searches], [["shellfish"]] * 2)

    def test_allergen_check_labels(self):
        self.store.posts = [post(1), post(2, unknown=True)]
        self.chat("dinner?", uses(("search_posts", {"query": "a", "allergies": ["egg"]})), says("Ok."))
        self.assertEqual([c["allergen_check"] for c in self.sent("chat_posts")[0]["posts"]],
                         ["no_match_found", "unknown"])

    def test_only_real_diets_reach_the_database(self):
        self.chat("dinner?", uses(("search_posts", {"query": "a", "diets": ["vegan", "carnivore"]})),
                  says("Ok."))
        self.assertEqual(self.store.searches[0]["diets"], ["vegan"])

    def test_bad_arguments_are_reported_to_the_model(self):
        for args in ({}, {"query": "  "}, '{"query": "chi', "[1, 2]"):
            with self.subTest(args=args):
                self.chat("dinner?", uses(("search_posts", args)), says("Which dish?"))
                self.assertEqual(self.tool_results()[0]["status"], "error")
                self.assertEqual(self.shown(), "Which dish?")
        self.assertEqual(self.store.searches, [])

    def test_database_error_is_hidden_and_the_chat_goes_on(self):
        self.embed.side_effect = RuntimeError("password=hunter2")
        self.chat("dinner?", uses(("search_posts", {"query": "a"})), says("Search is down."))
        self.assertEqual(self.tool_results()[0]["status"], "error")
        self.assertNotIn("hunter2", json.dumps([self.bedrock.requests, self.events]))
        self.assertIn("chat_done", self.names())

    def test_unknown_tool(self):
        self.chat("hey", uses(("delete_user", {})), says("Sorry."))
        self.assertEqual(self.tool_results()[0]["content"][0]["json"], {"error": "unknown tool"})

    def test_posts_found_before_the_allergy_are_not_shown_unchecked(self):
        self.store.posts = [post(1, "Peanut noodles")]
        self.chat("I'm allergic to peanuts. Dinner?",
                  uses(("search_posts", {"query": "noodles"}),
                       ("remember", {"kind": "allergy", "value": "peanut"})), says("Here."))
        cards = [c for d in self.sent("chat_posts") for c in d["posts"]]
        self.assertEqual([c for c in cards if c["allergen_check"] == "not_requested"], [])
        self.assertIn("removed", self.tool_results()[1]["content"][0]["json"])

    def test_trending(self):
        self.store.trending = [{**post(i), "similarity": None} for i in (3, 1, 2)]
        self.chat("what's trending?", uses(("get_trending_posts", {"limit": 2})), says("Pasta."))
        self.assertEqual([p["id"] for p in self.sent("chat_posts")[0]["posts"]], [3, 1])

    def test_similar_to_the_photo_keeps_the_order(self):
        self.store.posts = [post(1), post(2)]
        self.chat("anything like this?", uses(("find_similar_posts", {})), says("Two."), media=jpeg())
        self.assertEqual([p["id"] for p in self.sent("chat_posts")[0]["posts"]], [2, 1])
        self.chat("anything like this?", uses(("find_similar_posts", {})), says("Send a photo."))
        self.assertEqual(self.tool_results()[0]["status"], "error")

    def test_reading_a_post_opens_it_for_the_conversation(self):
        self.store.posts = [post(4)]
        self.chat("tell me about it", uses(("get_post", {"post_id": 4})), says("Quick."))
        self.assertEqual(self.store.active, 4)
        self.assertEqual(self.sent("chat_post")[0]["post"]["post_id"], 4)


    def test_overview_of_a_search(self):
        self.store.posts = [post(1), post(2)]
        self.store.facts = [{"kind": "allergy", "value": "peanut"}]
        self.bedrock = FakeBedrock(says("Eggs are great.\n**On the app**\n• [Pasta](post:1) and "
                                        "[Fake](post:9) or [Bad](https://x.y)"))
        agent = self.agent()
        shown = agent.overview("ann", "  eggs ")
        self.assertEqual(shown["query"], "eggs")
        self.assertIn("[Pasta](post:1) and Fake or Bad", shown["text"])
        self.assertIn("peanut", self.store.searches[0]["terms"])    # as in every search
        asked = json.loads(self.bedrock.requests[0]["messages"][0]["content"][0]["text"])
        self.assertEqual(asked["found"]["common_ingredients"], ["chicken"])
        self.assertEqual(agent.overview("ann", "Eggs"), shown)      # without asking the model
        self.assertEqual(self.store.messages, [])

        saved = agent.keep_overview("ann", shown["id"])
        self.assertEqual(agent.keep_overview("ann", shown["id"]), saved)
        self.assertEqual([m[1:3] for m in self.store.messages], [("user", "eggs"), ("assistant", shown["text"])])
        for sub, overview_id in (("bob", shown["id"]), ("ann", "nope")):
            with self.assertRaisesRegex(ChatError, "not_found"):
                agent.keep_overview(sub, overview_id)

    def test_overview_that_is_not_written(self):
        self.bedrock = FakeBedrock(says("NONE"), says("cut off", stop="max_tokens"))
        agent = self.agent()
        nothing = agent.overview("ann", "tife akintan")
        self.assertEqual(nothing["text"], "")
        for query, code in (("eggs", "overview_failed"), ("e ", "bad_message")):
            with self.assertRaisesRegex(ChatError, code):
                agent.overview("ann", query)
        with self.assertRaisesRegex(ChatError, "not_found"):
            agent.keep_overview("ann", nothing["id"])
        agent._overviews_written["ann"] = DAILY_LIMIT
        with self.assertRaisesRegex(ChatError, "daily_limit"):
            agent.overview("ann", "rice")

    def test_overview_of_a_post(self):
        self.store.posts = [post(4, "Ofada Rice")]
        self.store.facts = [{"kind": "allergy", "value": "chicken"}]
        self.bedrock = FakeBedrock(says("Has chicken.\n• **Tip** [Rest](post:4) it."), says("cut", stop="max_tokens"))
        agent = self.agent()
        shown = agent.post_overview("ann", 4)
        self.assertEqual((shown["query"], shown["text"]), ("Ofada Rice", "Has chicken.\n• **Tip** Rest it."))
        asked = json.loads(self.bedrock.requests[0]["messages"][0]["content"][0]["text"])
        self.assertIn("chicken", str(asked["recipe"]["allergen_warning"]))
        self.assertNotIn("card", asked["recipe"])
        self.assertEqual(agent.post_overview("ann", 4), shown)      # without asking the model
        self.assertEqual(self.store.messages, [])

        agent.keep_overview("ann", shown["id"])
        self.assertEqual([m[1:3] for m in self.store.messages], [("user", "Ofada Rice"), ("assistant", shown["text"])])
        self.assertEqual(self.store.messages[1][3]["tools"], ["post_analyze"])
        self.assertEqual(self.store.active, 4)      # a follow-up is about this post

        with self.assertRaisesRegex(ChatError, "overview_failed"):
            agent.post_overview("bob", 4)
        agent._overviews_written["ann"] = DAILY_LIMIT
        self.store.posts = [post(5)]
        for post_id, code in ((4, "not_found"), (5, "daily_limit")):    # 4 was cached, but is gone now
            with self.assertRaisesRegex(ChatError, code):
                agent.post_overview("ann", post_id)

    def test_analyzing_the_open_post(self):
        self.store.posts = [post(4, ingredients=[
            {"name": "Rice", "quantity": 200, "unit": "g"}, {"name": "chicken", "quantity": "300", "unit": "g"},
            {"name": "salt", "quantity": None, "unit": "to taste"}])]
        self.store.facts = [{"kind": "allergy", "value": "chicken"}]
        self.chat("analyze this dish", uses(("post_analyze", {})), says("Tasty."), post_id=4)
        result = self.result()
        self.assertEqual((result["cost"]["total"], result["cost"]["per_serving"]), (13.16, 6.58))
        self.assertEqual(result["cost"]["without_a_price"], ["salt"])
        self.assertEqual(result["steps"], ["Cook the chicken to 74 C."])
        self.assertIn("chicken", str(result["allergen_warning"]))
        self.assertEqual(self.sent("chat_post"), [])    # they are looking at it
        self.assertIn("none", result["card"])
        self.assertEqual(self.store.active, 4)

    def test_a_chat_about_a_post_is_called_after_the_dish(self):
        dish = {**post(4), "dish_name": "Ofada Rice"}
        self.store.posts = [dish, {**post(5), "dish_name": " "}]
        chat_id = self.chat("Analyze this dish", says("Tasty."), post_id=4)["conversation_id"]
        self.assertEqual(self.store.titles[chat_id], "Ofada Rice")
        self.assertEqual(self.store.messages[0][2], "Analyze this dish")     # the question stays as it is

        for post_id in (None, 5, 99):       # no post, no name, or not visible to this user
            chat_id = self.chat("What is this?", says("Hm."), post_id=post_id)["conversation_id"]
            self.assertEqual(self.store.titles[chat_id], "What is this?")

    def test_analyzing_another_post_shows_it(self):
        self.store.posts = [post(4), post(5)]
        self.chat("analyze the other one", uses(("post_analyze", {"post_id": 5})), says("Ok."), post_id=4)
        self.assertEqual(self.sent("chat_post")[0]["post"]["post_id"], 5)
        self.assertNotIn("card", self.result())
        self.assertEqual(self.result()["cost"], "not known for this post")  # no amounts
        self.chat("analyze it", uses(("post_analyze", {"post_id": 99})), says("Gone."))
        self.assertEqual(self.tool_results()[0]["status"], "error")

    def test_analysis_goes_on_without_prices_or_nutrition(self):
        self.store.posts = [post(4, ingredients=[{"name": "rice", "quantity": 1, "unit": "cup"}])]
        full = self.store.full_post
        self.store.full_post = lambda *args: {**full(*args), "nutrition": nutrition_data(None)}
        self.find_prices.side_effect = RuntimeError("database")
        with mock.patch("builtins.print"):
            self.chat("analyze this dish", uses(("post_analyze", {})), says("Ok."), post_id=4)
        result = self.result()
        self.assertIsNone(result["nutrition"])
        self.assertEqual((result["health"], result["cost"]), ("not known for this post",) * 2)

    def test_a_cost_that_cannot_be_right_is_left_out(self):
        for kilos, known in ((6, True), (60, False)):       # rice for 2 servings, at 19.30 a kilo
            self.store.posts = [post(4, ingredients=[{"name": "rice", "quantity": kilos, "unit": "kg"}])]
            self.chat("analyze this dish", uses(("post_analyze", {})), says("Ok."), post_id=4)
            self.assertEqual(isinstance(self.result()["cost"], dict), known)

    def test_amounts_and_health(self):
        for item, expected in (((2, "Tbsp"), (30, "ml")), ((1.5, "cups"), (360, "ml")), ((3, None), (3, "")),
                               ((2, "pieces"), (2, "piece")), ((1, "pinch"), None), ((0, "g"), None),
                               (("some", "g"), None)):
            with self.subTest(item=item):
                self.assertEqual(amount({"quantity": item[0], "unit": item[1]}), expected)
        self.assertEqual(health_notes({"protein_g": 30, "sodium_mg": 900, "fiber_g": 1}),
                         ["high in protein", "high in sodium"])


# ------------------------------------------------------------ generate_recipe
class RecipeTest(ChatCase):
    def make(self, text="write a recipe", **args):
        self.chat(text, uses(("generate_recipe", {"dish": "Chicken rice", **args})), says("Enjoy!"))

    def test_recipe_is_saved_and_shown(self):
        self.make()
        self.write_recipe.assert_called_once_with("Chicken rice")
        self.assertEqual(self.names(),
                         ["chat_started", "chat_status", "chat_token", "chat_recipe", "chat_done"])
        card = self.sent("chat_recipe")[0]
        self.assertEqual((card["id"], card["ai_generated"], card["dish_name"], card["difficulty"]),
                         ("r1", True, "Chicken rice", "Easy"))
        sub, message_id, _ = self.store.recipes[0]
        self.assertEqual((sub, message_id), ("ann", "m2"))

    def test_constraints_and_allergies_are_in_the_request(self):
        self.store.facts = [{"kind": "allergy", "value": "egg"}]
        self.make(constraints=["under 30 minutes"], allergies=["sesame"])
        self.write_recipe.assert_called_once_with(
            "Chicken rice (under 30 minutes, no egg, no sesame)")

    def test_recipe_with_the_allergen_is_thrown_away(self):
        self.store.facts = [{"kind": "allergy", "value": "peanuts"}]
        in_step = recipe_fields()
        in_step["steps"][0]["description"] = "Top with satay sauce."
        for fields in (recipe_fields(["rice", "Peanut butter"]), in_step):
            self.write_recipe.return_value = ("Chicken rice", fields)
            self.make()
            self.assertIn("thrown away", self.tool_results()[0]["content"][0]["json"]["error"])
            self.assertNotIn("chat_recipe", self.names())
        self.assertEqual(self.store.recipes, [])

    def test_one_recipe_per_message(self):
        call = ("generate_recipe", {"dish": "Soup"})
        self.chat("two soups", uses(call, call), says("Here is one."))
        self.assertEqual([r["status"] for r in self.tool_results()], ["success", "error"])
        self.assertEqual(len(self.sent("chat_recipe")), 1)
        self.write_recipe.assert_called_once()

    def test_recipe_writer_failure(self):
        self.write_recipe.side_effect = RuntimeError("boom")
        self.make()
        self.assertEqual(self.tool_results()[0]["status"], "error")
        self.assertNotIn("chat_recipe", self.names())
        self.assertEqual(self.shown(), "Enjoy!")

    def test_difficulty_follows_the_number_of_steps(self):
        for steps, difficulty in {6: "Easy", 7: "Medium", 9: "Medium", 10: "Hard"}.items():
            self.assertEqual(to_row("x", recipe_fields(steps=steps))["difficulty"], difficulty)

    def test_ingredients_overrule_the_dietary_flags(self):
        dietary = to_row("x", recipe_fields(["flour", "butter", "almonds"], nut_free=True,
                                            dairy_free=True, gluten_free=True, halal=True))["dietary"]
        self.assertEqual((dietary["nut_free"], dietary["dairy_free"], dietary["gluten_free"]),
                         (False, False, False))
        self.assertTrue(dietary["halal"])
        self.assertTrue(to_row("x", recipe_fields(["rice"], nut_free=True))["dietary"]["nut_free"])

    def test_nutrition_is_flattened(self):
        nutrition = to_row("x", recipe_fields())["nutrition"]
        self.assertEqual((nutrition["servings"], nutrition["calories_per_serving"],
                          nutrition["protein_g"], nutrition["fat_g"]), (2, 500, 30, None))


# ------------------------------------------------------------------- remember
class RememberTest(ChatCase):
    def test_user_is_asked_to_confirm_a_new_fact(self):
        self.chat("I'm vegan", uses(("remember", {"kind": "diet", "value": "vegan"})), says("Noted."))
        self.assertEqual(self.sent("chat_memory"), [{"id": "f1", "kind": "diet", "value": "vegan"}])

    def test_known_fact_is_not_asked_again(self):
        self.store.facts = [{"kind": "diet", "value": "vegan"}]
        self.chat("I'm vegan", uses(("remember", {"kind": "diet", "value": "vegan"})), says("I know."))
        self.assertNotIn("chat_memory", self.names())

    def test_new_allergy_counts_before_it_is_confirmed(self):
        self.chat("allergic to eggs, dinner?",
                  uses(("remember", {"kind": "allergy", "value": "eggs"}),
                       ("search_posts", {"query": "dinner"})), says("Here."))
        self.assertEqual(self.store.searches[0]["tags"], ["egg"])

    def test_invalid_facts_are_refused(self):
        for args in ({"kind": "password", "value": "x"}, {"kind": "diet", "value": " "}, {}):
            self.chat("hey", uses(("remember", args)), says("Ok."))
            self.assertEqual(self.tool_results()[0]["status"], "error")
        self.assertEqual(self.store.facts, [])


# ------------------------------------------------------------ session memory
class SummaryTest(ChatCase):
    def talk(self, messages):
        self.store.owners["c1"] = "ann"
        self.store.messages = [("c1", ("user", "assistant")[i % 2], f"text {i}", None)
                               for i in range(messages)]
        self.bedrock = FakeBedrock(says("Likes rice."))
        return self.agent().summarize("c1")

    def test_oldest_messages_are_folded_in(self):
        self.store.summaries["c1"] = "Is vegan."
        self.assertTrue(self.talk(SUMMARIZE_AT + 2))
        asked = json.loads(self.bedrock.requests[0]["messages"][0]["content"][0]["text"])
        self.assertEqual((asked["notes"], len(asked["messages"])),
                         ("Is vegan.", SUMMARIZE_AT + 2 - KEEP))
        self.assertNotIn("toolConfig", self.bedrock.requests[0])
        self.assertEqual((self.store.summaries["c1"], self.store.summarized_to),
                         ("Likes rice.", f"m{SUMMARIZE_AT + 2 - KEEP}"))

    def test_short_conversation_is_left_alone(self):
        self.assertFalse(self.talk(SUMMARIZE_AT))
        self.assertEqual(self.bedrock.requests, [])

    def test_summary_is_given_to_the_model(self):
        self.store.owners["c1"] = "ann"
        self.store.summaries["c1"] = "Likes rice."
        self.chat("hey", says("Hi"), conversation_id="c1")
        system = self.bedrock.requests[0]["system"][0]["text"]
        self.assertIn("Likes rice.", system)
        self.assertIn(STEERING, system)


# --------------------------------------------------------- the agents' READMEs
class ReadmeTest(unittest.TestCase):
    def test_readmes_match_the_code(self):
        agents = build_agents(None, embed=None, write_recipe=None, write_field=None,
                              find_prices=None, similar_posts=None)
        names = [a.name for agent in agents for a in agent.actions()]
        self.assertEqual(len(names), len(set(names)))
        for agent in agents:
            with self.subTest(agent=agent.NAME):
                table = agent.readme().partition("## Actions")[2].partition("\n## ")[0]
                listed = re.findall(r"^\| `(\w+)`", table, re.M)
                self.assertEqual(listed, [a.name for a in agent.actions()])
                for name in listed:
                    self.assertIn(name, agent.when_to_use())

    def test_the_app_name_is_only_in_the_rule_against_it(self):
        agent = ChatAgent(None, build_agents(None, embed=None, write_recipe=None, write_field=None,
                                             find_prices=None, similar_posts=None), client=mock.Mock())
        self.assertNotIn("gomeal", (json.dumps(agent.tools) + agent.guide).lower())
        self.assertEqual(SYSTEM.lower().count("gomeal"), 1)

    def test_replies_are_always_in_english(self):
        self.assertIn("always reply in English", SYSTEM)

    def test_every_agent_folder_has_a_readme(self):
        for folder in (ROOT / "agents").iterdir():
            if (folder / "__init__.py").exists():
                self.assertTrue((folder / "README.md").exists(), folder.name)


# ------------------------------------------------------------------ allergens
class AllergenTest(unittest.TestCase):
    def test_tags(self):
        for allergy, tags in {
            "peanuts": ["peanut"], "Peanut allergy": ["peanut"], "nuts": ["peanut", "tree_nut"],
            "tree nuts": ["tree_nut"], "dairy": ["milk"], "lactose": ["milk"],
            "allergic to shellfish": ["shellfish"], "seafood": ["fish", "shellfish"],
            "celiac": ["gluten"], "kiwi": [], "": [], "no": [],
        }.items():
            with self.subTest(allergy=allergy):
                self.assertEqual(resolve([allergy])[0], tags)

    def test_unlisted_allergy_is_searched_by_name(self):
        self.assertEqual(resolve(["Strawberries", "kiwi"]), ([], ["kiwi", "strawberrie"]))

    def test_hidden_sources_are_found(self):
        for allergy, ingredient in {"milk": "Grated Parmesan", "gluten": "Soy sauce",
                                    "egg": "Mayonnaise", "peanut": "Satay sauce",
                                    "fish": "Worcestershire sauce", "nuts": "Basil pesto",
                                    "sesame": "Hummus", "soy": "Firm TOFU"}.items():
            with self.subTest(allergy=allergy):
                self.assertTrue(matches([ingredient], resolve([allergy])[1]))
                self.assertFalse(matches(["White rice"], resolve([allergy])[1]))

    # Known bug: words match inside other words, so good recipes are thrown away.
    @unittest.expectedFailure
    def test_egg_is_not_found_in_veggies(self):
        self.assertEqual(matches(["Chop the veggies."], resolve(["egg"])[1]), [])

    @unittest.expectedFailure
    def test_rye_is_not_found_in_air_fryer(self):
        self.assertEqual(matches(["Heat the air fryer."], resolve(["gluten"])[1]), [])

    # Known bug: an allergy in another alphabet is dropped, so nothing is filtered.
    @unittest.expectedFailure
    def test_allergy_in_another_alphabet_is_not_ignored(self):
        self.assertNotEqual(resolve(["арахис"]), ([], []))


# ------------------------------------------------------------------- database
class StoreTest(unittest.TestCase):
    """Checks what is sent to the database. The SQL itself only runs in live_chat.py."""

    def setUp(self):
        self.query = mock.Mock(return_value=[])
        self.store = ChatStore(self.query)

    def test_conversations_and_memories_belong_to_their_user(self):
        self.assertIsNone(self.store.open_conversation("bob", "c1", "hi"))
        self.assertFalse(self.store.answer_memory("bob", "f1", True))
        self.assertIsNone(self.store.open_history("bob", "c1"))
        self.assertEqual(CartStore(self.query).carts("bob"), [])
        for (sql, params), expected in zip((c.args for c in self.query.call_args_list),
                                           (("c1", "bob"), ("f1", "bob"), ("c1", "bob"), ("bob",))):
            self.assertIn("user_sub = %s", sql)
            self.assertEqual(params, expected)

    def test_answer_memory_confirms_or_deletes(self):
        self.query.return_value = [{"id": 1}]
        for keep, verb in ((True, "UPDATE"), (False, "DELETE")):
            self.assertTrue(self.store.answer_memory("ann", "f1", keep))
            self.assertTrue(self.query.call_args.args[0].startswith(verb))

    def test_history_is_oldest_first(self):
        self.query.return_value = [{"role": "assistant", "content": "2"},
                                   {"role": "user", "content": "1"}]
        self.assertEqual([r["content"] for r in self.store.history("c1", 12)], ["1", "2"])

    def test_title_is_shortened(self):
        self.query.return_value = [{"id": "c1"}]
        self.store.open_conversation("ann", None, "x" * 500)
        self.assertEqual(self.query.call_args.args[1], ("ann", "x" * 80))

    def test_search_parameters(self):
        self.query.return_value = None
        self.assertEqual(PostStore(self.query).search_posts("ann", [0.5, 1], ["egg"], ["mayo"], ["vegan"]), [])
        self.assertEqual(self.query.call_args.args[1], {
            "sub": "ann", "vec": "[0.5,1]", "tags": ["egg"], "terms": ["mayo"],
            "diets": ["vegan"], "limit": 5})

    def test_feed_card_matches_the_backend(self):
        url = "https://ok.test/v/original.mp4"
        self.assertEqual(_video(url, "ready", ["720p", "360p"]), {
            "status": "ready", "poster_url": "https://ok.test/v/poster.jpg", "renditions": [
                {"quality": q, "url": f"https://ok.test/v/quality/{q}.mp4"} for q in ("360p", "720p")]})
        self.assertIsNone(_video("https://ok.test/a.mp4", "ready", []))
        self.assertIsNone(_video(url, None, None))
        self.assertEqual(_category({"cuisine": ["thai"], "dish_type": ["curry", "dinner"]}), "dinner")
        empty = dict.fromkeys(("profile_name", "profile_img_url", "first_name", "last_name", "level",
                               "xp", "badge", "tag_color", "avatar", "scope_tags", "video_status",
                               "renditions", "action_counts", "user_actions", "dietary", "image_url",
                               "media_type", "media_duration", "description", "difficulty"))
        FeedCard.model_validate(_card({**empty, "id": 1, "user_sub": "ann", "dish_name": "Rice",
                                       "num_ingredients": 0}))

    def test_deleting_is_only_for_the_users_own_chats(self):
        self.assertFalse(self.store.delete_conversation("bob", "c1"))
        sql, params = self.query.call_args.args
        self.assertIn("user_sub = %s", sql)
        self.assertEqual(params, ("c1", "bob"))

    def test_rating_is_only_for_the_users_own_replies(self):
        self.assertFalse(self.store.rate_message("bob", "m1", 1))
        sql, params = self.query.call_args.args
        self.assertIn("c.user_sub = %(sub)s", sql)
        self.assertIn("m.role = 'assistant'", sql)
        self.assertEqual(params, {"id": "m1", "sub": "bob", "rating": 1})

    def test_reopened_chat_has_its_cards(self):
        when = datetime(2026, 11, 6, tzinfo=UTC)
        cost = {"event": "chat_cost", "data": {"total": 5}}
        message = {"id": "m1", "role": "assistant", "content": "Here.", "created_at": when,
                   "metadata": {"post_ids": [1, 2], "cards": [cost]}, "rating": -1, "recipes": [{"id": "r1"}]}
        self.query.side_effect = [[{"ok": 1}], [message]]
        self.store.posts.cards = lambda sub, ids: {1: feed_card(post(1))}  # post 2 was deleted
        opened, = self.store.open_history("ann", "c1")
        self.assertEqual([c["event"] for c in opened["cards"]],
                         ["chat_posts", "chat_cost", "chat_recipe"])
        self.assertEqual([p["id"] for p in opened["cards"][0]["data"]["posts"]], [1])
        self.assertEqual(opened["rating"], -1)


# --------------------------------------------------------------------- media of a chat
class ChatMediaTest(unittest.TestCase):
    def setUp(self):
        self.s3 = mock.Mock()
        patch = mock.patch.object(chat_media, "_s3", return_value=self.s3)
        patch.start()
        self.addCleanup(patch.stop)

    def test_photo_is_saved_without_its_metadata(self):
        buffer = io.BytesIO()
        exif = Image.Exif()
        exif[0x0112], exif[0x010E] = 6, "home address"  # sideways, with a description
        Image.new("RGB", (400, 200), "red").save(buffer, "JPEG", exif=exif)
        key = chat_media.save("18", buffer.getvalue(), "photo")
        self.assertRegex(key, r"^18/ai_messages/[0-9a-f]{32}\.jpg$")
        put = self.s3.put_object.call_args.kwargs
        self.assertEqual((put["Key"], put["ContentType"]), (key, "image/jpeg"))
        self.assertNotIn(b"home address", put["Body"])
        self.assertEqual(Image.open(io.BytesIO(put["Body"])).size, (200, 400))

    def test_video_type(self):
        for data, extension in ((b"\0\0\0\x18ftypqt  ", "mov"), (b"\0\0\0\x18ftypisom", "mp4"),
                                (b"\x1a\x45\xdf\xa3", "webm")):
            self.assertTrue(chat_media.save("18", data, "video").endswith("." + extension))

    def test_uploaded_file_is_copied_only_from_our_bucket(self):
        url = "https://gomeal-storage.s3.amazonaws.com/18/messages/videos/1.mp4"
        self.assertTrue(chat_media.save("18", url, "video").endswith(".mp4"))
        self.assertEqual(self.s3.copy_object.call_args.kwargs["CopySource"]["Key"], "18/messages/videos/1.mp4")
        self.assertIsNone(chat_media.save("18", "https://ok.test/a.mp4", "video"))

    def test_open_and_delete(self):
        store, files = mock.Mock(), mock.Mock()
        agent = ChatAgent(store, [], client=mock.Mock(), media_files=files)
        store.open_history.return_value = [{"id": "1", "media_url": None, "media_key": "k"},
                                           {"id": "2", "media_url": None, "media_key": None}]
        files.url.return_value = "https://signed"
        self.assertEqual(agent.open("ann", "c1"), [{"id": "1", "media_url": "https://signed"},
                                                   {"id": "2", "media_url": None}])
        store.open_history.return_value = None
        self.assertIsNone(agent.open("bob", "c1"))
        store.media_keys.return_value = ["k"]
        store.delete_conversation.return_value = False
        self.assertFalse(agent.delete("bob", "c1"))
        files.delete.assert_not_called()
        store.delete_conversation.return_value = True
        self.assertTrue(agent.delete("ann", "c1"))
        files.delete.assert_called_once_with(["k"])


# --------------------------------------------------------------------- speech
def recording(seconds, volume=0.3, rate=44100):
    """An m4a file with a tone in it, like the phone's recorder makes."""
    import av
    import numpy as np

    out = io.BytesIO()
    with av.open(out, "w", format="mp4") as container:
        stream = container.add_stream("aac", rate=rate, layout="mono")
        tone = volume * np.sin(np.arange(int(seconds * rate)) * 2 * np.pi * 220 / rate)
        frame = av.AudioFrame.from_ndarray(tone.astype("float32")[None], "fltp", "mono")
        frame.rate = rate
        for packet in [*stream.encode(frame), *stream.encode(None)]:
            container.mux(packet)
    return out.getvalue()


class SpeechTest(unittest.TestCase):
    def test_recording_is_decoded(self):
        audio = decode_audio(recording(2))
        self.assertAlmostEqual(audio.size / SAMPLE_RATE, 2, delta=0.1)
        self.assertFalse(is_silent(audio))

    def test_silence(self):
        self.assertTrue(is_silent(decode_audio(recording(2, volume=0.0005))))

    def test_speech_is_always_heard_as_english(self):
        transcriber = Transcriber.__new__(Transcriber)     # without loading Whisper
        transcriber.device = transcriber.dtype = None
        transcriber.lock = threading.Lock()
        transcriber.model = mock.Mock()
        transcriber.processor = mock.Mock()
        transcriber.processor.return_value.to.return_value = {"input_features": "sound"}
        transcriber.processor.batch_decode.return_value = [" Jollof rice "]
        with mock.patch.dict(sys.modules, torch=mock.MagicMock()):
            self.assertEqual(transcriber.transcribe(recording(1)), "Jollof rice")
        asked = transcriber.model.generate.call_args.kwargs
        self.assertEqual((asked["language"], asked["task"]), ("en", "transcribe"))

    def test_bad_recordings(self):
        for data, code in ((b"not audio", "bad_audio"), (recording(3), "audio_too_long")):
            with self.assertRaisesRegex(SpeechError, code):
                decode_audio(data, max_seconds=2)

    def test_speakable(self):
        self.assertEqual(speakable("## Jollof\n\n- **Rice**\n- Tomato, fresh.\nEnjoy \U0001F35A!"),
                         "Jollof. Rice. Tomato, fresh. Enjoy !")
        self.assertEqual(speakable("See [this post](https://x.y/z) now"), "See this post now")
        self.assertEqual(speakable("One two. Three four five.", limit=15), "One two.")
        self.assertEqual(speakable("\U0001F35A"), "")

    def test_sentences(self):
        def cut(text, size):
            sentences, parts = Sentences(), []
            for i in range(0, len(text), size):
                parts += sentences.add(text[i:i + size])
            return [p.strip() for p in parts + sentences.finish()]

        for text, parts in (
                ("Sure! Heat the oil first. Then add 1.5 cups of rice!",
                 ["Sure! Heat the oil first.", "Then add 1.5 cups of rice!"]),
                ("Cook the chicken to 165. Then let it rest for 5 min. before cutting. Enjoy it!",
                 ["Cook the chicken to 165. Then let it rest for 5 min. before cutting.", "Enjoy it!"]),
                ("Here are the steps:\n1. Chop two onions\n2. Fry them until soft",
                 ["Here are the steps:", "1. Chop two onions", "2. Fry them until soft"]),
                ("no ending at all", ["no ending at all"]), ("", [])):
            for size in (1, 3, 7, 100):     # however the model splits its words
                with self.subTest(text=text, size=size):
                    self.assertEqual(cut(text, size), parts)

    def test_speaker(self):
        client = mock.Mock()
        client.synthesize_speech.return_value = {"AudioStream": io.BytesIO(b"mp3")}
        self.assertEqual(Speaker(client).speak("hi", "Ruth"), b"mp3")
        self.assertEqual(client.synthesize_speech.call_args.kwargs["VoiceId"], "Ruth")

    def test_agent_reads_out_only_the_users_own_replies(self):
        store, speak = FakeStore(), mock.Mock(return_value=b"mp3")
        store.reply_text = lambda sub, message_id: "**Hi** there" if sub == "ann" else None
        agent = ChatAgent(store, [], client=mock.Mock(), speak=speak)
        self.assertEqual(agent.speak("ann", "m1", "Ruth"), b"mp3")
        speak.assert_called_once_with("Hi there", "Ruth")
        off = ChatAgent(store, [], client=mock.Mock())
        for who, sub, voice, code in ((agent, "bob", "Ruth", "not_found"), (agent, "ann", "Eve", "bad_voice"),
                                      (off, "ann", "Ruth", "voice_unavailable")):
            with self.assertRaisesRegex(ChatError, code):
                who.speak(sub, "m1", voice)
        agent._spoken["ann"] = DAILY_LIMIT * 2
        with self.assertRaisesRegex(ChatError, "daily_limit"):
            agent.speak("ann", "m1", "Ruth")
        speak.assert_called_once()

    def test_parts_of_a_reply_count_as_one(self):
        speak = mock.Mock(return_value=b"mp3")
        agent = ChatAgent(FakeStore(), [], client=mock.Mock(), speak=speak)
        agent.start_speaking("ann", "Ruth")
        self.assertEqual([agent.speak_part(t, "Ruth") for t in ("**Hi** there. ", "\U0001F35A!")],
                         [b"mp3", None])
        speak.assert_called_once_with("Hi there.", "Ruth")
        self.assertEqual(agent._spoken["ann"], 1)
        with self.assertRaisesRegex(ChatError, "bad_voice"):
            agent.start_speaking("ann", "Eve")
        agent._spoken["ann"] = DAILY_LIMIT * 2
        with self.assertRaisesRegex(ChatError, "daily_limit"):
            agent.start_speaking("ann", "Ruth")

    def test_agent(self):
        store = FakeStore()
        self.assertEqual(ChatAgent(store, [], client=mock.Mock(), transcribe=lambda a: "hi")
                         .transcribe("ann", b"x"), "hi")
        silent = ChatAgent(store, [], client=mock.Mock(), transcribe=mock.Mock(side_effect=SpeechError("no_speech")))
        off = ChatAgent(store, [], client=mock.Mock())
        for agent, code in ((silent, "no_speech"), (off, "voice_unavailable")):
            with self.assertRaisesRegex(ChatError, code):
                agent.transcribe("ann", b"x")
        store.today = DAILY_LIMIT
        with self.assertRaisesRegex(ChatError, "daily_limit"):
            silent.transcribe("ann", b"x")


# --------------------------------------------------------------------- socket
class FakeSio:
    def __init__(self):
        self.handlers, self.sent, self.status, self.order = {}, [], [], []

    def on(self, event):
        def register(handler):
            self.handlers[event] = handler
            return handler
        return register

    async def emit(self, event, data, to=None):
        (self.status if event.startswith("generating_") else self.sent).append((to, event, data))
        self.order.append((event, data.get("generating")))


class SocketTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sio, self.agent = FakeSio(), mock.Mock()
        self.agent.run.return_value = None
        register_chat(self.sio, {"s1": {"sub": "ann"}, "s2": {"sub": "ann"}, "s3": {"sub": "bob"}},
                      self.agent)
        patch = mock.patch("builtins.print")
        patch.start()
        self.addCleanup(patch.stop)

    async def send(self, sid, data, event="chat_message"):
        return await self.sio.handlers[event](sid, data)

    async def wait_for(self, count):
        async with asyncio.timeout(5):
            while len(self.sio.sent) < count:
                await asyncio.sleep(0.001)
        await asyncio.sleep(0.01)  # lets the reply finish and free the user

    async def test_events_reach_only_the_sender_in_order(self):
        def run(sub, text, conversation_id, emit, media, post_id):
            for i in range(20):
                emit("chat_token", {"text": str(i)})
        self.agent.run = run
        self.assertEqual(await self.send("s1", {"text": "hey"}), {"ok": True})
        await self.wait_for(20)
        self.assertEqual(self.sio.sent,
                         [("s1", "chat_token", {"text": str(i)}) for i in range(20)])

    async def test_app_is_told_while_a_reply_is_generated(self):
        def run(sub, text, conversation_id, emit, media, post_id):
            emit("chat_done", {})
            return {"conversation_id": "c1"}
        self.agent.run = run
        await self.send("s1", {"text": "hey"})
        await self.wait_for(1)
        self.assertEqual(self.sio.order, [("generating_chat", True), ("chat_done", None),
                                          ("generating_chat", False)])
        self.assertEqual([(to, d["conversation_id"]) for to, _, d in self.sio.status],
                         [("s1", None), ("s1", "c1")])

    async def test_generating_ends_after_an_error_too(self):
        self.agent.run.side_effect = RuntimeError
        await self.send("s1", {"text": "hey", "conversation_id": "c1"})
        await self.wait_for(1)
        self.assertEqual(self.sio.order, [("generating_chat", True), ("chat_error", None),
                                          ("generating_chat", False)])

    async def test_bad_requests(self):
        self.assertEqual(await self.send("nobody", {"text": "hey"}), {"error": "unauthorized_access"})
        for data in (None, "hey", {}, {"text": 5}, {"text": "hey", "conversation_id": 5},
                     {"text": None, "media": b""}, {"text": "hey", "post_id": "7"}, {"text": "hey", "media": "abc"},
                     {"media_url": 5}, {"media": b"x", "media_url": "https://ok.test/a.jpg"}):
            self.assertEqual(await self.send("s1", data), {"error": "bad_message"})
        self.agent.run.assert_not_called()

    async def test_media_reaches_the_agent(self):
        for data, text, sent in (({"media": b"jpg"}, "", b"jpg"),
                                 ({"text": "hey"}, "hey", None),
                                 ({"text": "how?", "media_url": "https://ok.test/a.mp4"}, "how?",
                                  "https://ok.test/a.mp4")):
            self.agent.run.reset_mock()
            self.assertEqual(await self.send("s1", data), {"ok": True})
            await asyncio.sleep(0.05)
            sub, got_text, _, _, got_media, _ = self.agent.run.call_args.args
            self.assertEqual((sub, got_text, got_media), ("ann", text, sent))

    async def test_errors_are_sent_as_codes(self):
        for error, code in ((ChatError("daily_limit"), "daily_limit"),
                            (RuntimeError("password=hunter2"), "chat_failed")):
            self.sio.sent.clear()
            self.agent.run.side_effect = error
            self.assertEqual(await self.send("s1", {"text": "hey"}), {"ok": True},
                             "the user must be free again after an error")
            await self.wait_for(1)
            self.assertEqual(self.sio.sent, [("s1", "chat_error", {"error": code})])

    async def test_one_reply_at_a_time_per_user(self):
        gate = threading.Event()
        self.addCleanup(gate.set)

        def run(sub, text, conversation_id, emit, media, post_id):
            gate.wait(5)
            emit("chat_done", {})
        self.agent.run = run
        self.assertEqual(await self.send("s1", {"text": "one"}), {"ok": True})
        self.assertEqual(await self.send("s2", {"text": "two"}), {"error": "still_replying"})
        self.assertEqual(await self.send("s3", {"text": "bob"}), {"ok": True})
        gate.set()
        await self.wait_for(2)
        self.assertEqual(await self.send("s2", {"text": "three"}), {"ok": True})
        await self.wait_for(3)

    async def test_summary_never_blocks_or_breaks_the_chat(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.agent.run.return_value = {"conversation_id": "c1", "message_id": "m1"}
        self.agent.summarize.side_effect = lambda conversation_id: gate.wait(5) and 1 / 0
        for _ in range(2):  # the second message is sent while the first is being summarized
            self.assertEqual(await self.send("s1", {"text": "hey"}), {"ok": True})
            await asyncio.sleep(0.05)
        self.agent.summarize.assert_called_once_with("c1")
        self.assertEqual(self.sio.sent, [])

    async def test_history(self):
        self.agent.store.conversations.return_value = [{"id": "c1"}]
        self.assertEqual(await self.send("s1", {}, "chat_history"), {"conversations": [{"id": "c1"}]})
        self.agent.open.return_value = None
        self.assertEqual(await self.send("s3", {"conversation_id": "c1"}, "chat_open"),
                         {"error": "conversation_not_found"})
        self.agent.open.assert_called_once_with("bob", "c1")
        for event in ("chat_history", "chat_open"):
            self.assertEqual(await self.send("nobody", {"conversation_id": "c1"}, event),
                             {"error": "unauthorized_access"})

    async def test_transcribe(self):
        event = "chat_transcribe"
        self.agent.transcribe.return_value = "jollof rice"
        self.assertEqual(await self.send("s1", {"audio": b"m4a"}, event), {"text": "jollof rice"})
        self.agent.transcribe.assert_called_once_with("ann", b"m4a")
        for data in (None, {}, {"audio": b""}, {"audio": "abc"}):
            self.assertEqual(await self.send("s1", data, event), {"error": "bad_message"})
        self.assertEqual(await self.send("nobody", {"audio": b"m4a"}, event),
                         {"error": "unauthorized_access"})
        for error, code in ((ChatError("no_speech"), "no_speech"),
                            (RuntimeError("cuda"), "transcribe_failed")):
            self.agent.transcribe.side_effect = error
            self.assertEqual(await self.send("s1", {"audio": b"m4a"}, event), {"error": code})

    async def test_one_recording_at_a_time_per_user(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.agent.transcribe.side_effect = lambda sub, audio: gate.wait(5) and "hi"
        first = asyncio.create_task(self.send("s1", {"audio": b"a"}, "chat_transcribe"))
        await asyncio.sleep(0.05)
        self.assertEqual(await self.send("s2", {"audio": b"b"}, "chat_transcribe"),
                         {"error": "still_transcribing"})
        gate.set()
        self.assertEqual(await first, {"text": "hi"})
        self.assertEqual(await self.send("s2", {"audio": b"b"}, "chat_transcribe"), {"text": "hi"})

    async def test_speak(self):
        event, data = "chat_speak", {"message_id": "6f1c1f0e-0000-4000-8000-000000000001", "voice": "Ruth"}
        self.agent.speak.return_value = b"mp3"
        self.assertEqual(await self.send("s1", data, event), {"audio": b"mp3"})
        self.agent.speak.assert_called_once_with("ann", data["message_id"], "Ruth")
        for bad in (None, {}, {**data, "message_id": "m1"}, {**data, "voice": 1}):
            self.assertEqual(await self.send("s1", bad, event), {"error": "bad_message"})
        self.assertEqual(await self.send("nobody", data, event), {"error": "unauthorized_access"})
        for error, code in ((ChatError("not_found"), "not_found"), (RuntimeError("aws"), "speak_failed")):
            self.agent.speak.side_effect = error
            self.assertEqual(await self.send("s1", data, event), {"error": code})

    async def test_reply_is_read_out_while_it_is_written(self):
        gate = threading.Event()
        self.addCleanup(gate.set)

        def run(sub, text, conversation_id, emit, media, post_id):
            emit("chat_token", {"text": "Heat the oil first. Let me look"})
            emit("chat_status", {"tool": "search_posts"})
            gate.wait(5)
            emit("chat_token", {"text": "Here is one"})
        self.agent.run = run
        self.agent.speak_part.side_effect = lambda text, voice: text.strip().encode()
        speech = {"id": "r1", "voice": "Ruth"}
        self.assertEqual(await self.send("s1", {"text": "hey", "speech": speech}),
                         {"ok": True, "speech": True})
        sound = lambda: [(e, d) for _, e, d in self.sio.sent if e.startswith("chat_audio")]
        await self.wait_for(4)      # the reply is still being written
        self.assertEqual(sound(), [("chat_audio", {"id": "r1", "audio": b"Heat the oil first."}),
                                   ("chat_audio", {"id": "r1", "audio": b"Let me look"})])
        gate.set()
        await self.wait_for(7)
        self.assertEqual(sound()[2:], [("chat_audio", {"id": "r1", "audio": b"Here is one"}),
                                       ("chat_audio_done", {"id": "r1"})])
        self.agent.start_speaking.assert_called_once_with("ann", "Ruth")

    async def test_reply_goes_on_when_it_cannot_be_read_out(self):
        self.agent.run = lambda s, t, c, emit, m, p: emit("chat_token", {"text": "Heat the oil."})
        for error, code in ((ChatError("daily_limit"), "daily_limit"), (RuntimeError("aws"), "speak_failed")):
            self.sio.sent.clear()
            self.agent.start_speaking.side_effect = error
            await self.send("s1", {"text": "hey", "speech": {"id": "r1", "voice": "Ruth"}})
            await self.wait_for(2)
            self.assertCountEqual(self.sio.sent, [
                ("s1", "chat_token", {"text": "Heat the oil."}),
                ("s1", "chat_audio_done", {"id": "r1", "error": code})])
        for bad in ("Ruth", {}, {"id": "", "voice": "Ruth"}, {"id": "x" * 65, "voice": "Ruth"}, {"id": "r1", "voice": 1}):
            self.assertEqual(await self.send("s3", {"text": "hey", "speech": bad}), {"error": "bad_message"})

    async def test_search_overview(self):
        for event, field, work in (("search_analyze", "query", self.agent.overview),
                                   ("search_keep", "id", self.agent.keep_overview)):
            work.return_value = {"id": "o1"}
            self.assertEqual(await self.send("s1", {field: "eggs"}, event), {"id": "o1"})
            work.assert_called_once_with("ann", "eggs")
            for bad in (None, {}, {field: 5}):
                self.assertEqual(await self.send("s1", bad, event), {"error": "bad_message"})
            self.assertEqual(await self.send("nobody", {field: "eggs"}, event), {"error": "unauthorized_access"})
            for error, code in ((ChatError("not_found"), "not_found"), (RuntimeError("aws"), "overview_failed")):
                work.side_effect = error
                self.assertEqual(await self.send("s1", {field: "eggs"}, event), {"error": code})

    async def test_cook_overview(self):
        self.agent.post_overview.return_value = {"id": "o1"}
        self.assertEqual(await self.send("s1", {"post_id": 4}, "cook_post_analyze"), {"id": "o1"})
        self.agent.post_overview.assert_called_once_with("ann", 4)
        for bad in (None, {}, {"post_id": "4"}, {"post_id": True}, {"post_id": 0}, {"post_id": 2**31}):
            self.assertEqual(await self.send("s1", bad, "cook_post_analyze"), {"error": "bad_message"})
        self.assertEqual(await self.send("nobody", {"post_id": 4}, "cook_post_analyze"), {"error": "unauthorized_access"})

    async def test_personality(self):
        self.assertEqual(await self.send("s1", {"text": "hey", "personality": "kids"}), {"ok": True})
        await asyncio.sleep(0.05)  # the reply runs in the background
        self.assertEqual(self.agent.run.call_args.kwargs, {"personality": "kids"})
        for bad in ("pirate", 5, ["kids"]):
            self.assertEqual(await self.send("s3", {"text": "hey", "personality": bad}),
                             {"error": "bad_message"})

    async def test_delete(self):
        delete, event = self.agent.delete, "chat_delete"
        delete.return_value = True
        self.assertEqual(await self.send("s1", {"conversation_id": "c1"}, event), {"ok": True})
        delete.assert_called_once_with("ann", "c1")
        delete.return_value = False
        self.assertEqual(await self.send("s3", {"conversation_id": "c1"}, event),
                         {"error": "conversation_not_found"})
        for bad in (None, {}, {"conversation_id": 1}):
            self.assertEqual(await self.send("s1", bad, event), {"error": "bad_message"})
        self.assertEqual(await self.send("nobody", {"conversation_id": "c1"}, event),
                         {"error": "unauthorized_access"})

    async def test_delete_waits_for_the_reply(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.agent.run.side_effect = lambda *args: gate.wait(5) and None
        await self.send("s1", {"text": "hey"})
        self.assertEqual(await self.send("s2", {"conversation_id": "c1"}, "chat_delete"),
                         {"error": "still_replying"})
        self.agent.delete.assert_not_called()

    async def test_rate(self):
        message, rate = "6f1c1f0e-0000-4000-8000-000000000001", self.agent.store.rate_message
        for rating in (1, -1, 0):
            rate.return_value = True
            self.assertEqual(await self.send("s1", {"message_id": message, "rating": rating}, "chat_rate"),
                             {"ok": True})
            rate.assert_called_with("ann", message, rating)
        rate.return_value = False
        self.assertEqual(await self.send("s3", {"message_id": message, "rating": 1}, "chat_rate"),
                         {"error": "not_found"})
        rate.reset_mock()
        for data in (None, {}, {"message_id": message}, {"message_id": message, "rating": 2},
                     {"message_id": message, "rating": True}, {"message_id": "m1", "rating": 1},
                     {"message_id": 5, "rating": 1}, {"rating": 1}):
            self.assertEqual(await self.send("s1", data, "chat_rate"), {"error": "bad_message"})
        rate.assert_not_called()
        self.assertEqual(await self.send("nobody", {"message_id": message, "rating": 1}, "chat_rate"),
                         {"error": "unauthorized_access"})

    async def test_memory_answer(self):
        event = "chat_memory_answer"
        answer = self.agent.store.answer_memory
        answer.return_value = True
        self.assertEqual(await self.send("s1", {"id": "f1", "keep": False}, event), {"ok": True})
        answer.assert_called_once_with("ann", "f1", False)
        answer.return_value = False
        self.assertEqual(await self.send("s3", {"id": "f1", "keep": True}, event),
                         {"error": "not_found"})
        self.assertEqual(await self.send("s1", {"id": "f1", "keep": "yes"}, event),
                         {"error": "bad_message"})
        self.assertEqual(await self.send("nobody", {"id": "f1", "keep": True}, event),
                         {"error": "unauthorized_access"})


class ImageSocketTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Importing the real ones would load the models and connect to the database.
        fakes = {name: mock.MagicMock() for name in ("agents.image", "routes.feedback", "services.storage")}
        with mock.patch.dict(sys.modules, fakes):
            sys.modules.pop("sockets.image_socket", None)
            self.module = importlib.import_module("sockets.image_socket")
        self.addCleanup(sys.modules.pop, "sockets.image_socket", None)
        self.scan = self.module.image_agent.run
        self.scan.return_value = {"items": [{"id": 1}], "similar_post_ids": [5]}
        self.sio = FakeSio()
        self.module.register_images(self.sio, {"s1": {"sub": "ann"}})
        self.frame = self.sio.handlers["image_frame"]
        patch = mock.patch("builtins.print")
        patch.start()
        self.addCleanup(patch.stop)

    async def test_frame(self):
        await self.frame("s1", {"data": b"x", "width": 4, "height": 4})
        self.assertEqual(self.sio.order, [("generating_image", True), ("frame_results", None),
                                          ("generating_image", False)])
        self.assertEqual(self.sio.sent[0][2]["similar_post_ids"], [5])

    async def test_failed_frame_ends_and_frees_the_session(self):
        for _ in range(2):
            self.sio.order.clear()
            self.assertIsNone(await self.frame("s1", {"data": b"x"}))
            self.assertEqual(self.sio.order, [("generating_image", True), ("detect_error", None),
                                              ("generating_image", False)])

    async def test_one_frame_at_a_time_and_only_signed_in(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        result = self.scan.return_value
        self.scan.side_effect = lambda *args, **kwargs: gate.wait(5) and result
        data = {"data": b"x", "width": 4, "height": 4}
        first = asyncio.create_task(self.frame("s1", data))
        await asyncio.sleep(0.05)
        self.assertEqual(await self.frame("s1", data), {"error": "frame_already_processing"})
        self.assertEqual(await self.frame("nobody", data), {"error": "unauthorized_access"})
        gate.set()
        await first
        self.assertEqual(len(self.sio.status), 2)


if __name__ == "__main__":
    unittest.main()
