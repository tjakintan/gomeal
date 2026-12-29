"""The leaderboard, the user's own rank, and other cooks' public profiles."""
from __future__ import annotations

from agents.context.agent import Action, Agent, Turn, int_arg, text_arg


class UsersAgent(Agent):
    NAME = "users"

    def __init__(self, store) -> None:
        self.store = store

    def actions(self) -> list[Action]:
        return [
            Action("get_leaderboard", "The highest ranked users, best first.", self.top, {
                "limit": {"type": "integer", "description": "1 to 20, normally 5"}}),
            Action("get_my_rank", "The user's own rank, and who is just above and below them.",
                   self.mine),
            Action("find_user", "Look up another cook's rank and level by profile name.", self.find, {
                "name": {"type": "string", "description": "The profile name, or part of it"}},
                ["name"]),
        ]

    @staticmethod
    def _show(turn: Turn, entries: list[dict]) -> dict:
        total = entries[0]["of"] if entries else 0
        turn.show("chat_leaderboard", {"rankings": [
            {k: v for k, v in e.items() if k != "of"} for e in entries]})
        return {"total_users": total, "users": [
            {**{k: e[k] for k in ("rank", "profile_name", "level", "xp", "bread", "badge")},
             **({"is_the_user": True} if e["sub"] == turn.sub else {})} for e in entries]}

    def top(self, args: dict, turn: Turn) -> dict:
        return self._show(turn, self.store.leaderboard(int_arg(args, "limit", 5, 1, 20)))

    def mine(self, args: dict, turn: Turn) -> dict:
        entries = self.store.around(turn.sub)
        if not entries:
            raise ValueError("this user is not ranked")
        return self._show(turn, entries)

    def find(self, args: dict, turn: Turn) -> dict:
        name = text_arg(args, "name").lstrip("@")
        if len(name) < 2:
            raise ValueError("a name of at least 2 letters is required")
        entries = self.store.find(turn.sub, name)
        return self._show(turn, entries) if entries else {"users": []}
