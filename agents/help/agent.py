"""How to use the app, and what to do when something in it does not work."""
from __future__ import annotations

from agents.context.agent import Action, Agent, Turn, strings
from agents.help.articles import ARTICLES, SUPPORT, TOUR

MAX_TOPICS = 3


class HelpAgent(Agent):
    NAME = "help"

    def actions(self) -> list[Action]:
        return [Action("get_app_help", "How to use the app: where things are, how a feature works, and "
                       "what to try when something is wrong.", self.help, {
            "topics": {"type": "array", "items": {"type": "string", "enum": list(ARTICLES)},
                       "description": f"1 to {MAX_TOPICS} topics that fit the question, best first"}},
            ["topics"])]

    def help(self, args: dict, turn: Turn) -> dict:
        topics = list(dict.fromkeys(t for t in strings(args.get("topics")) if t in ARTICLES))[:MAX_TOPICS]
        if not topics:
            raise ValueError("topics must be from: " + ", ".join(ARTICLES))
        return {"help": {topic: list(ARTICLES[topic]) for topic in topics},
                "see_it_in_the_app": TOUR,
                "contact_the_team": SUPPORT,
                "note": "The app shows no card for this, so write the steps in the reply."}
