"""The user's credits (XP, bread, level, streak) and how to earn more."""
from __future__ import annotations

from agents.context.agent import Action, Agent, Turn
from agents.credit.rewards import BADGE_LEVELS, REWARDS, STREAK_REWARDS, XP_PER_LEVEL
from schemas import Credits


class CreditAgent(Agent):
    NAME = "credit"

    def __init__(self, store) -> None:
        self.store = store

    def actions(self) -> list[Action]:
        return [
            Action("get_my_credits", "The user's own XP, bread, level, badge and streak, and the "
                   "rewards they received lately.", self.mine),
            Action("get_reward_rules", "What each action pays, the streak rewards, and how levels "
                   "and badges work.", self.rules),
        ]

    def mine(self, args: dict, turn: Turn) -> dict:
        balance = self.store.balance(turn.sub)
        if not balance:
            raise ValueError("this user has no active account")
        streak = self.store.streak(turn.sub)
        claimed = set(self.store.milestones(turn.sub))
        ahead = [m for m in sorted(STREAK_REWARDS)
                 if m > streak.get("current_streak", 0) and m not in claimed]
        if ahead:
            streak = {**streak, "next_milestone": ahead[0], "next_reward": STREAK_REWARDS[ahead[0]]}
        posts = [{"post_id": r["post_id"], "dish_name": r["dish_name"] or "",
                  "credited_at": r["credited_at"].isoformat(), **r["popup"]}
                 for r in self.store.post_rewards(turn.sub)]
        credits = Credits(
            **balance, streak=streak, recent_posts=posts,
            posts_in_review=self.store.in_review(turn.sub),
            xp_to_next_level=XP_PER_LEVEL - balance["xp"] % XP_PER_LEVEL).model_dump(mode="json")
        turn.show("chat_credits", credits)
        return {**credits, "actions_last_30_days": self.store.actions(turn.sub),
                "note": "Only rewards for posts are recorded one by one."}

    def rules(self, args: dict, turn: Turn) -> dict:
        rules = {"actions": REWARDS, "streaks": {str(k): v for k, v in STREAK_REWARDS.items()},
                 "xp_per_level": XP_PER_LEVEL,
                 "badge_starts_at_level": {str(k): v for k, v in BADGE_LEVELS.items()}}
        turn.show("chat_reward_rules", rules)
        return {**rules, "notes": [
            "The person who does the action earns it, not the owner of the post.",
            "CREATE_POST is paid once the post passes review.",
            "A streak is days in a row with an approved post. Each streak reward is paid once."]}
