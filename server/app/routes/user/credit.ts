import cron from "node-cron";
import db from "@/services/db";
import { send_push_notification_to_user_devices } from "@/services/push";
import { getIO } from "@/services/socket";
import { APPROVED_POST_FILTER } from "../internal/moderation";
import log_user_actions from "../user/log";

import { apply_reward, mark_rewards_shown } from "../user/reward";
import { get_user_streak, record_approved_post } from "../user/streak";
import { ActionWeights } from "@/types/user.types";
import { AppliedReward, RewardPopup, REWARDS } from "@/types/reward.types";
import { StreakUpdateResponse } from "@/types/streak.types";

const BATCH_SIZE = 200;

/** Push "Your post was approved" when the app isn't open. Set to false to turn it off. */
const SEND_APPROVED_PUSH = true;

type CreditedPost = {
    post_id: number;
    user_sub: string;
    uploaded_on: string;
    dish_name: string;
    media_type: string;
    difficulty: string | null;
};

// Same shape as the "reward-action" answer
type PaidReward = AppliedReward & { xpDelta: number; breadDelta: number };

/**
 * Counts one approved post: streak day, milestone rewards, the CREATE_POST reward,
 * and the credited mark, all or nothing, so each post pays once. Returns null if another server got there first or the post is
 * no longer approved.
 */
const credit_post = async (
    post_id: number,
): Promise<{
    post: CreditedPost;
    update: StreakUpdateResponse;
    paid: PaidReward | null;
} | null> => {
    const client = await db.connect();

    try {
        await client.query("BEGIN");

        const claimed = await client.query(
            `SELECT pc.post_id, pc.user_sub, pc.uploaded_on::text AS uploaded_on,
                    p.dish_name, p.media_type, p.difficulty
             FROM post_credit pc
             JOIN post p ON p.id = pc.post_id
             WHERE pc.post_id = $1
               AND pc.credited_at IS NULL
               AND p.status = 'active'
               ${APPROVED_POST_FILTER}
             FOR UPDATE OF pc SKIP LOCKED`,
            [post_id],
        );

        const post = claimed.rows[0] as CreditedPost | undefined;
        if (!post) {
            await client.query("ROLLBACK");
            return null;
        }

        const update = await record_approved_post(
            client,
            post.user_sub,
            post.post_id,
            post.uploaded_on,
        );

        // get_reward_user_action refuses CREATE_POST, so this is the only place it's paid
        // Runs after the milestone rewards, so the totals it returns include them.
        const reward = REWARDS.CREATE_POST ?? { xp: 0, bread: 0 };
        const totals = await apply_reward(client, post.user_sub, reward);
        const paid = totals && {
            ...totals,
            xpDelta: reward.xp,
            breadDelta: reward.bread,
        };

        // Saved with the credit, so a popup can't be lost if the app is closed
        const popup: RewardPopup | null = paid && {
            xpDelta: paid.xpDelta,
            breadDelta: paid.breadDelta,
            milestone: update.milestone_reached ?? null,
            reward: update.reward ?? null,
        };

        await client.query(
            "UPDATE post_credit SET credited_at = NOW(), popup = $2::jsonb WHERE post_id = $1",
            [post_id, popup && JSON.stringify(popup)],
        );

        await client.query("COMMIT");
        return { post, update, paid };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
};

/** True if the user has the app open on screen on at least one device. */
const is_app_open = async (user_sub: string): Promise<boolean> => {
    const sockets = await getIO().in(user_sub).fetchSockets();
    return sockets.some((s) => s.data.appState === "active");
};

/**
 * App open: send the banner and streak popup now, and mark them as seen.
 * App closed or in the background: send only the new numbers. The popup stays saved
 * and the app asks for it (get-missed-rewards) the next time it's opened.
 */
const announce_credit = async (
    post: CreditedPost,
    update: StreakUpdateResponse,
    paid: PaidReward | null,
): Promise<void> => {
    const { user_sub, post_id } = post;
    const open = await is_app_open(user_sub);

    // Empty if the app opened a moment ago and has already shown it
    const show_now = open && (await mark_rewards_shown(user_sub, [post_id])).length > 0;

    if (paid) {
        getIO().to(user_sub).emit("reward-granted", {
            ...paid,
            post_id,
            ...(show_now ? {} : { xpDelta: 0, breadDelta: 0 }), // totals only, no banner
        });
    }

    // What the user should see now, which can differ from the stored streak when the
    // approved post is an old one.
    const { streak } = await get_user_streak(user_sub);
    getIO().to(user_sub).emit("streak-updated", {
        ...update,
        current_streak: streak.current_streak,
        ...(show_now ? {} : { milestone_reached: null, reward: null }),
    });

    if (!open && SEND_APPROVED_PUSH) {
        await send_push_notification_to_user_devices({
            receiver_sub: user_sub,
            title: "✅ Your post was approved",
            body: `${post.dish_name.trim()} is now live on GoMeal.`,
            data: {
                type: "post_approved",
                post_id,
            },
        });
    }
};

/** Counts every approved post that hasn't counted yet. */
export const run_post_credits = async (): Promise<void> => {
    const waiting = await db.query(
        `SELECT pc.post_id
         FROM post_credit pc
         JOIN post p ON p.id = pc.post_id
         WHERE pc.credited_at IS NULL
           AND p.status = 'active'
           ${APPROVED_POST_FILTER}
         ORDER BY pc.uploaded_on, pc.post_id
         LIMIT ${BATCH_SIZE}`,
    );

    let leaderboardChanged = false;

    for (const { post_id } of waiting.rows) {
        try {
            const credited = await credit_post(post_id);
            if (!credited) continue;

            const { post, update, paid } = credited;
            console.log(`[automated]=>post_credited_${post_id}_user_${post.user_sub}`);

            if (paid) leaderboardChanged = true;

            // Moved here from the upload route, so the action is only logged for approved posts.
            await log_user_actions({
                user_sub: post.user_sub,
                action_type: "CREATE_POST",
                target_type: "POST",
                target_id: post_id,
                metadata: {
                    dish_name: post.dish_name,
                    media_type: post.media_type,
                    difficulty: post.difficulty,
                },
                context: {
                    source: "post_upload",
                },
                action_weight: ActionWeights.CREATE_POST,
            });

            await announce_credit(post, update, paid);
        } catch (e) {
            // one bad post shouldn't stop the rest of the batch
            console.error(`[automated]=>post_credit_error_${post_id}_${e}`);
        }
    }

    if (leaderboardChanged) getIO().emit("leaderboard-updated");
};

/**
 * Approval can come from the worker or from someone changing the moderation row by
 * hand, and neither tells the backend. So look for newly approved posts every minute.
 */
export const credit_approved_posts = () => {
    cron.schedule("* * * * *", async () => {
        try {
            await run_post_credits();
        } catch (e) {
            console.error(`[automated]=>post_credit_error_${e}`);
        }
    });
};
