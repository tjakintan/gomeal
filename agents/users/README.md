# Users agent

The leaderboard and public profiles.

## When to use
- For who is on top, call get_leaderboard. For their own rank, call get_my_rank. For another cook's
  rank or level, call find_user.

## Actions

| Action | What it does | Card the app gets |
| --- | --- | --- |
| `get_leaderboard` | The top users | `chat_leaderboard` |
| `get_my_rank` | The user, with one person above and one below | `chat_leaderboard` |
| `find_user` | Up to 3 users by profile name | `chat_leaderboard` |

## Cards

`chat_leaderboard`: `{ rankings: LeaderboardEntry[] }`, in [`schemas/feed.py`](../../schemas/feed.py).

## Rules

- The order is the backend's: level, XP, bread, then who acted first. Change both together.
- Only fields the app shows publicly are read. Never add email, birthday or login data here.
