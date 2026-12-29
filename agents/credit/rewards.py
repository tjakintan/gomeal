"""The rules for XP and bread. A copy of the backend's: change both together."""

# types/reward.types.ts. The person who does the action earns it, not the post's owner.
REWARDS = {
    "CREATE_POST": {"xp": 30, "bread": 15},   # paid once the post passes review
    "COOK_POST": {"xp": 50, "bread": 25},
    "STAR_POST": {"xp": 25, "bread": 12},
    "SHARE_POST": {"xp": 20, "bread": 10},
    "LIKE_POST": {"xp": 15, "bread": 7},
    "VIEW_POST": {"xp": 5, "bread": 2},
    "DELETE_POST": {"xp": -30, "bread": 0},
}
# Days in a row with an approved post. Each is paid once per user, ever.
STREAK_REWARDS = {
    1: {"xp": 0, "bread": 0},
    3: {"xp": 100, "bread": 150},
    7: {"xp": 300, "bread": 400},
    14: {"xp": 500, "bread": 1000},
    30: {"xp": 700, "bread": 3000},
    100: {"xp": 1500, "bread": 10000},
}
# routes/user/reward.ts
XP_PER_LEVEL = 100
BADGE_LEVELS = {1: 1, 2: 20, 3: 40, 4: 70, 5: 120, 6: 200}  # badge -> level it starts at
