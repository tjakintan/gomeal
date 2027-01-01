import { StreakRewardGranted } from "./streak.types";
import { ActionType, BadgeLevel } from "./user.types";

export type AppliedReward = {
    xp: number;
    bread: number;
    level: number;
    badge: BadgeLevel;
};


export type RewardPopup = {
    xpDelta: number;
    breadDelta: number;
    milestone: number | null;
    reward: StreakRewardGranted | null; 
};

export type MissedRewards = {
    items: (RewardPopup & { post_id: number })[];
    current_streak: number;
    totals: { xp: number; bread: number; level: number; badge: BadgeLevel } | null;
};

export const REWARDS: Record<ActionType, { xp: number; bread: number }> = {
    CREATE_POST: { xp: 30, bread: 15 },
    LIKE_POST: { xp: 15, bread: 7 },
    COOK_POST: { xp: 50, bread: 25 },
    VIEW_POST: { xp: 5, bread: 2 },
    DELETE_POST: { xp: -30, bread: 0 },
    SHARE_POST: { xp: 20, bread: 10 },
    STAR_POST: { xp: 25, bread: 12 },
};

export type StreakReward = { xp: number; bread: number };

export const STREAK_REWARDS: Record<number, StreakReward> = {
    1:   { xp: 0,    bread: 0 },
    3:   { xp: 100, bread: 150 },
    7:   { xp: 300, bread: 400 },
    14:  { xp: 500, bread: 1000 },
    30:  { xp: 700, bread: 3000 },
    100: { xp: 1500, bread: 10000 },
};