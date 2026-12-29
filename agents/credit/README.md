# Credit agent

Tells users what they have earned and how to earn more: XP, bread, level, badge and streak.

## When to use
- For their own credits, XP, bread, level, badge or streak, call get_my_credits. For how to earn
  more, call get_reward_rules, and get_my_credits too if the advice should fit them. Suggest only
  ways that the rules list, and never spamming or fake posts.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `get_my_credits` | Balance, streak, next streak reward and rewards for recent posts | `chat_credits` |
| `get_reward_rules` | What every action pays | `chat_reward_rules` |

## Cards

- `chat_credits`: `Credits` in [`schemas/credit.py`](../../schemas/credit.py). An item of
  `recent_posts` is the app's `RewardPopup` plus `post_id`, `dish_name` and `credited_at`.
- `chat_reward_rules`: `{ actions, streaks, xp_per_level, badge_starts_at_level }`.

## Rules

- [`rewards.py`](rewards.py) is a copy of `REWARDS` and `STREAK_REWARDS` in the backend. Change both
  together.
- Only rewards for posts are recorded one by one (`post_credit`). Other actions just raise the total.
- The agent only reads. The backend pays.
