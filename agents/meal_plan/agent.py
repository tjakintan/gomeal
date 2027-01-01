"""The user's meal plan: posts from the app for breakfast, lunch and dinner, with their carts."""
from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from agents.cart.agent import CART, GRAMS, line_price
from agents.context.agent import ALLERGIES, Action, Agent, Turn, strings, text_arg
from agents.context.allergens import matches
from agents.meal_plan.store import MEALS
from agents.post.agent import DIET_FILTER, amount

MAX_MEALS = 21      # a week
MAX_DAYS = 31
MAX_AHEAD = 366
MAX_NOTE = 1000     # as in the app
MAX_CART = 60       # items
SUGGESTIONS = 2     # for each meal

DATE = {"type": "string", "description": "YYYY-MM-DD, worked out from today's date"}
MEAL = {"type": "string", "enum": list(MEALS)}


class MealPlanAgent(Agent):
    NAME = "meal_plan"

    def __init__(self, store, post_agent, cart_agent) -> None:
        """store: MealPlanStore. The other two find the posts and make the carts."""
        self.store, self.post_agent, self.cart_agent = store, post_agent, cart_agent

    def actions(self) -> list[Action]:
        return [
            Action("suggest_meals", "Find dishes that cooks posted for several meals at once, such "
                   "as a whole day.", self.suggest, {
                       "meals": {"type": "array", "items": {
                           "type": "object", "required": ["meal", "query"], "properties": {
                               "meal": MEAL,
                               "query": {"type": "string", "description": "What to look for, such as "
                                         "eggs and toast. Different for every meal"}}}},
                       "diets": DIET_FILTER, "allergies": ALLERGIES}, ["meals"]),
            Action("get_meal_plan", "Read what the user has planned to eat.", self.read, {
                "from": {**DATE, "description": "YYYY-MM-DD. Today when left out"},
                "to": {**DATE, "description": "YYYY-MM-DD, included. Six days later when left out"}}),
            Action("plan_meals", "Put dishes, carts or notes in the user's meal plan.", self.plan, {
                "meals": {"type": "array", "items": {
                    "type": "object", "required": ["date", "meal"], "properties": {
                        "date": DATE, "meal": MEAL,
                        "post_id": {"type": "integer", "description": "The post to eat. Leave it out "
                                    "to keep the one that is planned"},
                        "cart": {**CART, "description": "The name of a cart the user has, to use for it"},
                        "new_cart": {"type": "boolean", "description": "True makes a cart with the "
                                     "ingredients of its post. Only when the user wants one"},
                        "note": {"type": "string", "description": "What the user wants to remember, "
                                 "or a dish that is not in the app"}}}},
                "one_cart": {"type": "boolean", "description": "True puts every new_cart meal in one "
                             "cart together, instead of a cart for each"},
                "replace": {"type": "boolean", "description": "True only when the user agreed to "
                            "replace what is planned there"},
                "allergies": ALLERGIES}, ["meals"]),
            Action("remove_from_plan", "Take a meal out of the user's plan, or only a part of it.",
                   self.remove, {
                       "date": DATE, "meal": MEAL,
                       "what": {"type": "string", "enum": ["everything", "post", "cart", "note"]}},
                   ["date", "meal", "what"]),
        ]

    # ---------------------------------------------------------------- dates
    def _today(self, sub: str) -> date:
        try:
            zone = ZoneInfo(self.store.timezone(sub) or "UTC")
        except (ValueError, OSError, KeyError):     # KeyError: there is no such timezone
            zone = UTC
        return datetime.now(zone).date()

    def notes(self, sub: str) -> list[str]:
        today = self._today(sub)
        days = ", ".join(f"{d:%A} {d.isoformat()}" for d in (today + timedelta(i) for i in range(1, 8)))
        return [f"For the user, today is {today:%A} {today.isoformat()}. After it come: {days}."]

    @staticmethod
    def _date(value, name: str = "date") -> date:
        try:
            return datetime.strptime(str(value), "%Y-%m-%d").date()
        except ValueError:
            raise ValueError(f"{name} must be a real date written as YYYY-MM-DD") from None

    # ---------------------------------------------------------------- reading
    def suggest(self, args: dict, turn: Turn) -> dict:
        wanted = [(m["meal"], text_arg(m, "query", 300)) for m in self._dicts(args)
                  if m.get("meal") in MEALS]
        wanted = [(meal, query) for meal, query in wanted if query][:MAX_MEALS]
        if not wanted:
            raise ValueError("at least one meal with a query is required")
        tags, terms = turn.add_allergies(strings(args.get("allergies")))
        posts, seen, meals = self.post_agent, set(), []
        for meal, query in wanted:
            rows = posts.store.search_posts(turn.sub, posts.embed(query), tags, terms, posts._diets(args))
            rows = [r for r in rows if r["id"] not in seen][:SUGGESTIONS]    # no dish for two meals
            seen |= {r["id"] for r in rows}
            meals.append({"meal": meal, "looked_for": query, **posts._show(turn, rows)})
        return {"meals": meals, "note": "a low similarity means it may not be what was looked for"}

    def read(self, args: dict, turn: Turn) -> dict:
        start = self._date(args["from"], "from") if args.get("from") else self._today(turn.sub)
        end = self._date(args["to"], "to") if args.get("to") else start + timedelta(6)
        if not 0 <= (end - start).days < MAX_DAYS:
            raise ValueError(f"to must be on or after from, and at most {MAX_DAYS} days in all")
        days = self.store.plan(turn.sub, [start + timedelta(i) for i in range((end - start).days + 1)])
        days = [d for d in days if d["note"] or any(map(self._filled, d["slots"]))]
        if days:
            turn.show("chat_meal_plan", {"days": days})
        return {"from": start.isoformat(), "to": end.isoformat(), "planned": self._brief(days),
                **({} if days else {"note": "nothing is planned on these days"})}

    @staticmethod
    def _filled(slot: dict) -> bool:
        return bool(slot["post"] or slot["cart"] or slot["note"])

    @staticmethod
    def _brief(days: list[dict]) -> list[dict]:
        return [{"date": f"{date.fromisoformat(d['date']):%A} {d['date']}", "note": d["note"], "meals": [
            {"meal": s["meal_type"], "post_id": s["post"] and s["post"]["post_id"],
             "dish": s["post"] and s["post"]["dish_name"], "cart": s["cart"] and s["cart"]["name"],
             "note": s["note"]} for s in d["slots"]]} for d in days]

    # ---------------------------------------------------------------- writing
    @staticmethod
    def _dicts(args: dict) -> list[dict]:
        meals = args.get("meals")
        return [m for m in meals if isinstance(m, dict)] if isinstance(meals, list) else []

    def plan(self, args: dict, turn: Turn) -> dict:
        meals = self._wanted(args, turn)
        dates = sorted({m["date"] for m in meals})
        now = {(d["date"], s["meal_type"]): s for d in self.store.plan(turn.sub, dates) for s in d["slots"]}
        posts = {}
        for meal in meals:
            there = now.get((meal["date"].isoformat(), meal["meal"]))
            # A cart is made from the post that is being planned, or from the one that is there already
            for post_id in (meal["post_id"], meal["new_cart"] and not meal["post_id"]
                            and there and there["post"] and there["post"]["post_id"]):
                if post_id and post_id not in posts:
                    posts[post_id] = self.post_agent.store.full_post(turn.sub, post_id)
                    if not posts[post_id]:
                        raise ValueError(f"there is no post {post_id}: use an id that a tool returned")
                if post_id:
                    meal["cook"] = posts[post_id]
            if meal["new_cart"] and not meal["cook"]:
                raise ValueError(f"{self._name(meal)} has no post to make a cart for")
        if args.get("replace") is not True:
            self._keep(meals, now)
        for meal in meals:
            if meal["cart"]:
                meal["cart_id"] = self.cart_agent._cart({"cart": meal["cart"]}, turn)["id"]

        made = self._make_carts(turn, [m for m in meals if m["new_cart"]], args.get("one_cart") is True)
        try:
            self.store.save(turn.sub, [
                {k: m[k] for k in ("date", "meal", "post_id", "cart_id", "note")} for m in meals])
        except Exception:
            for cart_id in made:    # they were only for this
                self.cart_agent.store.delete(turn.sub, cart_id)
            raise
        # Without this it takes back that it planned the dish earlier
        kept = [f"{self._name(m)} already had {slot['post']['dish_name']}, planned earlier" for m in meals
                if (slot := now.get((m["date"].isoformat(), m["meal"]))) and slot["post"]
                and m["post_id"] in (None, slot["post"]["post_id"])]
        return {"saved": True, "new_carts": list(made.values()),
                **({"only_added_to": kept} if kept else {}), **self._changed(turn, dates),
                **self._warning(args, turn, posts)}

    def _wanted(self, args: dict, turn: Turn) -> list[dict]:
        today, meals = self._today(turn.sub), {}
        for raw in self._dicts(args):
            day, meal = self._date(raw.get("date")), raw.get("meal")
            if meal not in MEALS:
                raise ValueError(f"meal must be one of {', '.join(MEALS)}")
            if not 0 <= (day - today).days <= MAX_AHEAD:
                raise ValueError(f"{day.isoformat()} is not from today, {today.isoformat()}, to a year "
                                 "from now. Ask which date they mean")
            post_id = raw.get("post_id")
            wanted = {"date": day, "meal": meal, "post_id": post_id if type(post_id) is int else None,
                      "cart": text_arg(raw, "cart"), "cart_id": None, "cook": None,
                      "new_cart": raw.get("new_cart") is True,
                      "note": str(raw.get("note") or "").strip()[:MAX_NOTE] or None}
            if wanted["cart"] and wanted["new_cart"]:
                raise ValueError("give a cart or new_cart, not both")
            if not any(wanted[k] for k in ("post_id", "cart", "new_cart", "note")):
                raise ValueError(f"{self._name(wanted)} needs a post_id, a cart, new_cart or a note")
            if (day, meal) in meals:
                raise ValueError(f"{self._name(wanted)} is there twice")
            meals[day, meal] = wanted
        if not 0 < len(meals) <= MAX_MEALS:
            raise ValueError(f"1 to {MAX_MEALS} meals are required")
        return list(meals.values())

    @staticmethod
    def _name(meal: dict) -> str:
        return f"{meal['meal']} on {meal['date']:%A} {meal['date'].isoformat()}"

    def _keep(self, meals: list[dict], now: dict) -> None:
        """Nothing that is planned already is replaced unasked."""
        taken = []
        for meal in meals:
            slot = now.get((meal["date"].isoformat(), meal["meal"]))
            if not slot:
                continue
            post, cart, note = slot["post"], slot["cart"], slot["note"]
            if meal["post_id"] and post and post["post_id"] != meal["post_id"]:
                taken.append(f"{self._name(meal)} has {post['dish_name']}")
            if (meal["cart"] or meal["new_cart"]) and cart:
                taken.append(f"{self._name(meal)} has the cart {cart['name']}")
            if meal["note"] and note and note != meal["note"]:
                taken.append(f"{self._name(meal)} has the note: {note[:80]}")
        if taken:
            raise ValueError(f"nothing was saved, because {'; '.join(taken[:6])}. Ask whether to "
                             "replace it, and then call this again with replace true")

    def _changed(self, turn: Turn, dates: list[date]) -> dict:
        days = self.store.plan(turn.sub, dates)
        # An earlier call in this reply may have shown the same days as they were then
        shown = {d["date"] for d in days}
        turn.cards = [c for c in turn.cards if c.event != "chat_meal_plan"
                      or not {d["date"] for d in c.data["days"]} <= shown]
        turn.show("chat_meal_plan", {"days": days})
        return {"plan": self._brief(days)}

    @staticmethod
    def _warning(args: dict, turn: Turn, posts: dict[int, dict]) -> dict:
        _, terms = turn.add_allergies(strings(args.get("allergies")))
        risky = {p["dish_name"]: found for p in posts.values() if (found := matches(
            [p["dish_name"] or "", *(str(i.get("name") or "") for i in p["ingredients"]
                                     if isinstance(i, dict))], terms))}
        return {"allergen_warning": risky} if risky else {}

    def remove(self, args: dict, turn: Turn) -> dict:
        day, meal, what = self._date(args.get("date")), args.get("meal"), args.get("what")
        if meal not in MEALS or what not in ("everything", "post", "cart", "note"):
            raise ValueError("a meal and what to remove from it are required")
        slot = next((s for d in self.store.plan(turn.sub, [day]) for s in d["slots"]
                     if s["meal_type"] == meal), None)
        if not slot or not (self._filled(slot) if what == "everything" else slot[what]):
            raise ValueError(f"there is no such thing in {meal} on {day.isoformat()}")
        self.store.remove(turn.sub, day, meal, what)
        return {"removed": what, **self._changed(turn, [day])}

    # ---------------------------------------------------------------- carts
    def _make_carts(self, turn: Turn, meals: list[dict], together: bool) -> dict[int, str]:
        """Fills in cart_id. Returns the new carts, id -> name."""
        if together and len(meals) > 1:
            first, last = min(m["date"] for m in meals), max(m["date"] for m in meals)
            name = f"Meals {first:%b} {first.day}" + ("" if first == last else f" to {last:%b} {last.day}")
            groups = [(name, meals)]
        else:   # the same dish twice still needs its ingredients twice
            groups = [(m["cook"]["dish_name"] or m["meal"], [m]) for m in meals]
        ready = [(name, group, self._lines([i for m in group for i in m["cook"]["ingredients"]]))
                 for name, group in groups]
        for name, _, lines in ready:
            if not lines:
                raise ValueError(f"the post {name} lists no ingredients, so there is nothing to put in "
                                 "a cart")
        taken = {" ".join(c["name"].split()).casefold() for c in self.cart_agent.store.carts(turn.sub)} \
            if ready else set()
        made = {}
        for name, group, lines in ready:
            base, number = " ".join(name.split())[:90], 2
            name = base
            while name.casefold() in taken:
                name, number = f"{base} {number}", number + 1
            taken.add(name.casefold())
            cart_id = self.cart_agent.store.create(turn.sub, name, lines)
            made[cart_id] = name
            for meal in group:
                meal["cart_id"] = cart_id
        return made

    def _lines(self, ingredients: list) -> list[dict]:
        """A post's ingredients -> cart rows, found in the catalog. A cart holds each of them once."""
        items = [i for i in ingredients if isinstance(i, dict) and str(i.get("name") or "").strip()][:MAX_CART]
        ids = {int(i["id"]) for i in items if str(i.get("id") or "").isdigit()}
        prices = self.store.ingredients(sorted(ids)) if ids else {}
        names = list(dict.fromkeys(str(i["name"]).strip().lower()[:60] for i in items
                                   if not str(i.get("id") or "").isdigit() or int(i["id"]) not in prices))
        found = self.cart_agent.find_prices(names) if names else {}
        lines: dict[int, dict] = {}
        for item in items:
            name = str(item["name"]).strip().lower()[:60]
            known = int(item["id"]) if str(item.get("id") or "").isdigit() else None
            if known in prices:
                ingredient_id, price = known, prices[known]
            else:
                match = found.get(name) or {}
                ingredient_id, price = match.get("ingredient_id"), match.get("price")
                if ingredient_id is None:
                    ingredient_id = self.cart_agent.store.create_ingredient(name)
            quantity, unit = amount(item) or (1, "piece")
            old = lines.get(ingredient_id)
            if old and old["unit"] != unit:
                quantity = round(sum(q * GRAMS[u] for q, u in ((old["quantity"], old["unit"]),
                                                               (quantity, unit))), 1)
                unit = "g"
            elif old:
                quantity += old["quantity"]
            lines[ingredient_id] = {
                "ingredient_id": ingredient_id, "quantity": quantity, "unit": unit,
                "price": None if price is None else line_price(float(price), quantity, unit)}
        return list(lines.values())
