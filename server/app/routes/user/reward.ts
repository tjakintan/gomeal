import db from "@/services/db";
import { PoolClient } from "pg";
import { AppliedReward, MissedRewards, RewardPopup, REWARDS } from "@/types/reward.types";
import { ActionType, BadgeLevel } from "@/types/user.types";

import { StreakRewardGranted } from "@/types/streak.types";
import { get_user_streak } from "./streak";


const XP_PER_LEVEL = 100;
/** Popups older than this are dropped instead of shown. */
const MISSED_POPUP_MAX_AGE = "30 days";


/**
 * Popups the user hasn't seen, oldest first. Reading them doesn't mark them: the app
 * does that with mark_rewards_shown, so a lost answer doesn't lose the popup.
 */
export const get_missed_rewards = async (user_sub: string): Promise<MissedRewards> => {
    const missed = await db.query(
        `SELECT post_id, popup
         FROM post_credit
         WHERE user_sub = $1
           AND popup IS NOT NULL
           AND shown_at IS NULL
           AND credited_at > NOW() - INTERVAL '${MISSED_POPUP_MAX_AGE}'
         ORDER BY credited_at, post_id`,
        [user_sub],
    );

    if (missed.rows.length === 0) return { items: [], current_streak: 0, totals: null };

    const [{ streak }, totals] = await Promise.all([
        get_user_streak(user_sub),
        db.query("SELECT xp, bread, level, badge FROM users WHERE sub = $1", [user_sub]),
    ]);

    return {
        items: missed.rows.map((r: { post_id: number; popup: RewardPopup }) => ({
            post_id: r.post_id,
            ...r.popup,
        })),
        current_streak: streak.current_streak,
        totals: totals.rows[0] ?? null,
    };
};

/** Marks popups as seen. Returns the ones that weren't already. */
export const mark_rewards_shown = async (
    user_sub: string,
    post_ids: number[],
): Promise<number[]> => {
    const result = await db.query(
        `UPDATE post_credit
         SET shown_at = NOW()
         WHERE user_sub = $1
           AND post_id = ANY($2::int[])
           AND popup IS NOT NULL
           AND shown_at IS NULL
         RETURNING post_id`,
        [user_sub, post_ids],
    );
    return result.rows.map((r: { post_id: number }) => r.post_id);
};


/**
 * Applies an xp/bread delta to a user. Does NOT open or commit a transaction:
 * the caller owns it, so this can run inside another transaction
 * (e.g. the streak update) and commit/roll back atomically with it.
 * Returns null if the user doesn't exist or isn't active.
 */
export const apply_reward = async (
    client: PoolClient,
    user_sub: string,
    reward: { xp: number; bread: number }
): Promise<AppliedReward | null> => {
    const result = await client.query(
        `
        WITH updated AS (
            SELECT
            sub,
            GREATEST(0, xp + $2) AS new_xp,
            GREATEST(0, bread + $3) AS new_bread,
            FLOOR(GREATEST(0, xp + $2) / $4) + 1 AS new_level
            FROM users
            WHERE sub = $1
            AND status = 'active'
        )
        UPDATE users u
        SET
            xp = updated.new_xp,
            bread = updated.new_bread,
            level = updated.new_level,
            badge = CASE
                WHEN updated.new_level >= 200 THEN 6
                WHEN updated.new_level >= 120 THEN 5
                WHEN updated.new_level >= 70  THEN 4
                WHEN updated.new_level >= 40  THEN 3
                WHEN updated.new_level >= 20  THEN 2
                ELSE 1
            END,
            last_action_at = NOW()
        FROM updated
        WHERE u.sub = updated.sub
        RETURNING u.xp, u.bread, u.level, u.badge
        `,
        [user_sub, reward.xp, reward.bread, XP_PER_LEVEL]
    );

    return (result.rows[0] as AppliedReward) ?? null;
};

/**
 * Actions that are only paid once the post is approved (see credit_approved_posts).
 * Asking for them here pays nothing, so an app version that still asks right after
 * an upload can't be paid early or twice.
 */
const PAID_ON_APPROVAL: readonly ActionType[] = ["CREATE_POST"];

export const get_reward_user_action = async (
    user_sub: string,
    action: ActionType
): Promise<{
    xp: number;
    bread: number;
    level: number;
    badge: BadgeLevel;
    xpDelta: number;
    breadDelta: number;
} | null> => {

    if (PAID_ON_APPROVAL.includes(action)) return null;

    const reward = REWARDS[action];
    if (!reward) return null;

    const client = await db.connect();

    try {

        await client.query("BEGIN");

        const applied = await apply_reward(client, user_sub, reward);

        if (!applied) {
            await client.query("ROLLBACK");
            return null;
        }

        await client.query("COMMIT");

        const { xp, bread, level, badge } = applied;

        return {
            xp,
            bread,
            level,
            badge,
            xpDelta: reward.xp,
            breadDelta: reward.bread,
        };

    } catch (err: any) {

        await client.query("ROLLBACK");
        console.error("Reward error", err.detail ?? err.message);
        return null;
    } finally {
        client.release();
    }
};
