"""Lasting facts about the user, which they confirm in the app."""
from __future__ import annotations

from agents.context.agent import Action, Agent, Turn, text_arg

KINDS = ["allergy", "diet", "like", "dislike", "skill", "equipment", "goal"]


class MemoryAgent(Agent):
    NAME = "memory"

    def __init__(self, store) -> None:
        """store: ChatStore, which also reads the facts back for every message."""
        self.store = store

    def actions(self) -> list[Action]:
        return [Action("remember", "Suggest a lasting fact about the user. The app asks them to "
                       "confirm it.", self.remember, {
            "kind": {"type": "string", "enum": KINDS},
            "value": {"type": "string", "description": "A few words, such as peanut"}},
            ["kind", "value"])]

    def remember(self, args: dict, turn: Turn) -> dict:
        kind, value = args.get("kind"), text_arg(args, "value", 200)
        if kind not in KINDS or not value:
            raise ValueError("a valid kind and value are required")
        if kind == "allergy":
            turn.add_allergies([value])
        memory_id = self.store.remember(turn.sub, kind, value)
        if memory_id:
            turn.emit("chat_memory", {"id": memory_id, "kind": kind, "value": value})
        return {"waiting_for_user_to_confirm": bool(memory_id)}
