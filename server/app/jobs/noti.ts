import cron from "node-cron";
import db from "@/services/db";
import { getIO } from "@/services/socket";

import { getNowInTimezone } from "@/utils/time";
import { send_push_notification, send_push_notification_to_user_devices } from "@/services/push";

import { fetch_post_image_url } from "@/routes/feed/feed";

import { get_user_profile_image, get_user_profile_name } from "@/routes/user/getProfile";
import { LEADERBOARD_ORDER } from "@/routes/user/leaderboard";

import { create_notification, create_system_notification } from "@/routes/user/notification";

import { blockedFilter } from "@/routes/user/block";
import { APPROVED_POST_FILTER } from "@/routes/internal/moderation";
import { get_user_streak, POSTED_TODAY_IN_REVIEW, STREAK_ALIVE } from "@/routes/user/streak";
import { get_avatar_image } from "@/routes/user/avatar";
import { get_group_title, muted_now } from "@/routes/messages/group";

/**
 * Notifications remain active for 3 months before being expired.
 */
const NOTIFICATION_RETENTION_INTERVAL = "3 months";

export const cleanup_notification = () => {
    cron.schedule("0 2 * * *", async () => {
        try {
            console.log(`[automated]=>noti_cleanup_started_running`);

            await db.query(`
                UPDATE notifications
                SET status = 'expired'
                WHERE created_at < NOW() - INTERVAL '${NOTIFICATION_RETENTION_INTERVAL}'
                  AND status <> 'expired'
            `);

            console.log(`[automated]=>noti_cleanup_done_running`);
        } catch (e) {
            console.error(`noti_cleanup_err_${e}`);
        }
    });
};


/**
 * Cron job that sends each user a daily cooking reminder at their
 * chosen local time.
 *
 * Runs every minute (tight polling interval since reminder times are
 * per-user and arbitrary, not aligned to any fixed schedule). For each
 * user with a configured reminder time:
 *   1. Converts their stored reminder time + timezone into a 5-minute
 *      matching window against the current time.
 *   2. Skips them if a reminder was already sent today (in their timezone).
 *   3. Sends the push and stamps last_reminder_sent_at.
 *
 * Note: users with cooking_reminder_time IS NULL are excluded at the
 * query level and never get a reminder (e.g. accounts created before a
 * default reminder time was introduced — needs a backfill).
 */
export const send_push_noti_cooking_reminder = () => {
    cron.schedule("* * * * *", async () => {
        try {
            const result = await db.query(`
                SELECT
                    user_sub,
                    cooking_reminder_time,
                    timezone,
                    last_reminder_sent_at
                FROM notification_settings
                WHERE cooking_reminder_time IS NOT NULL
            `);

            if (result.rows.length === 0) return;

            console.log(`[automated]=>cooking_reminder_started`);

            for (const row of result.rows) {
                if (!row.cooking_reminder_time) continue;

                // cooking_reminder_time comes back as a Postgres TIME
                // ("HH:MM:SS"); slice to "HH:MM" and split into numbers.
                const [remHour, remMin] = row.cooking_reminder_time
                    .toString()
                    .slice(0, 5)
                    .split(":")
                    .map(Number);

                // Current time in the user's own timezone, not server time.
                const { hour, minute, dateString } = getNowInTimezone(row.timezone);

                // Compare as minutes-since-midnight so we can use a simple
                // range check instead of juggling hour/minute separately.
                const nowMinutes = hour * 60 + minute;
                const targetMinutes = remHour * 60 + remMin;

                // 5-minute window: since this job runs every minute, this
                // gives some slack for slow queries/ties without needing
                // an exact-minute match.
                const isWithinReminderWindow =
                    nowMinutes >= targetMinutes && nowMinutes < targetMinutes + 5;

                console.log(
                    `[automated]=>cooking_checked_user_${row.user_sub}_at_time_${hour}:${minute}_with_target_${remHour}:${remMin}_window_${isWithinReminderWindow}`
                );

                if (!isWithinReminderWindow) continue;

                // Prevent duplicate sends within the same 5-min window
                // (job runs every minute, so without this check the user
                // could get up to 5 reminders in a row).
                if (row.last_reminder_sent_at) {
                    const lastSentDateString = new Date(row.last_reminder_sent_at)
                        .toLocaleDateString("en-US", { timeZone: row.timezone });
                    if (lastSentDateString === dateString) continue;
                }

                await create_system_notification(row.user_sub, "cooking_reminder");

                await send_push_notification_to_user_devices({
                    receiver_sub: row.user_sub,
                    title: "Let's cook ⏰",
                    body: "Try making something delicious today. 🍳",
                    data: { type: "cook_reminder" },
                });

                // Stamp send time so today's window won't fire again for this user.
                await db.query(
                    `UPDATE notification_settings
                     SET last_reminder_sent_at = NOW()
                     WHERE user_sub = $1`,
                    [row.user_sub]
                );

                console.log(`[automated]=>cooking_reminder_sent_user_${row.user_sub}`);
            }

            console.log(`[automated]=>cooking_reminder_finished`);
        } catch (e) {
            console.error(`[automated]=>cooking_reminder_error_${e}`);
        }
    });
};



/**
 * Independent notification systems:
 *
 * TREND:
 * - Selects globally trending posts.
 * - Does not use user taste embeddings.
 * - Notifies eligible users regardless of personal relevance.
 *
 */

const TREND_USER_COOLDOWN_INTERVAL = "8 hours";
const TREND_POST_COOLDOWN_INTERVAL = "12 hours";

/**
 * Notify users about globally trending posts.
 *
 * Runs every 30 minutes.
 * Selects the strongest currently trending post, then fans it out
 * to eligible users without filtering by taste embedding.
 */
export const send_push_noti_trending = () => {
    cron.schedule("*/30 * * * *", async () => {
        try {
            console.log("[automated] => trending_noti_started");

            const result = await db.query(`
                SELECT
                    p.id,
                    p.dish_name,
                    p.trend_rank,
                    p.trend_score,
                    p.trend_velocity,
                    p.user_sub
                FROM post p
                WHERE p.trend_rank <= 10
                    AND p.trend_score >= 0.08
                    AND p.last_ranked_at > NOW() - INTERVAL '2 hours'
                    AND (
                        p.last_trending_notification_at IS NULL
                        OR p.last_trending_notification_at
                            < NOW() - INTERVAL '${TREND_POST_COOLDOWN_INTERVAL}'
                    )
                    AND p.status = 'active'
                    ${APPROVED_POST_FILTER}
                ORDER BY
                    p.trend_score DESC,
                    p.trend_velocity DESC
                LIMIT 1
            `);

            if (result.rows.length === 0) {
                console.log("[automated] => trending_noti_no_candidates");
                return;
            }

            const post = result.rows[0];
            const image_url = await fetch_post_image_url(post.id);

            /*
             * All users with registered push tokens are candidates.
             * No user_embeddings or post_embeddings join here.
             *
             * DISTINCT prevents multi-device users from consuming
             * multiple recipient slots.
             */
            const receiversResult = await db.query(`
                SELECT DISTINCT pt.user_sub
                FROM push_tokens pt
                WHERE pt.user_sub <> $1::text
                    AND MOD(ABS(HASHTEXT(pt.user_sub)), 2) = 0
                    ${blockedFilter("$1", "pt.user_sub")}
            `, [post.user_sub]);

            const candidateReceivers: string[] =
                receiversResult.rows.map(
                    (row: { user_sub: string }) => row.user_sub
                );

            if (candidateReceivers.length === 0) {
                console.log(
                    `[automated] => trending_noti_no_receivers_${post.id}`
                );
                return;
            }

            // Independent cooldown for global trending notifications.
            const cooldownResult = await db.query(`
                SELECT DISTINCT receiver_sub
                FROM notifications
                WHERE receiver_sub = ANY($1::text[])
                  AND action_type = 'trend'
                  AND created_at > NOW() - INTERVAL '${TREND_USER_COOLDOWN_INTERVAL}'
            `, [candidateReceivers]);

            const recentlyNotified = new Set<string>(
                cooldownResult.rows.map(
                    (row: { receiver_sub: string }) => row.receiver_sub
                )
            );

            const eligibleReceivers = candidateReceivers.filter(
                (sub) => !recentlyNotified.has(sub)
            );

            console.log(
                `[automated] => trending_post_${post.id}` +
                `_candidates_${candidateReceivers.length}` +
                `_eligible_${eligibleReceivers.length}`
            );

            if (eligibleReceivers.length === 0) {
                console.log(
                    `[automated] => trending_noti_all_on_cooldown_${post.id}`
                );
                return;
            }

            // Create one in-app notification per recipient.
            await Promise.all(
                eligibleReceivers.map((receiver_sub) =>
                    create_notification({
                        receiver_sub,
                        actor_sub: post.user_sub,
                        action_type: "trend",
                        post_id: post.id,
                    })
                )
            );

            // The helper delivers to the receiver's registered devices.
            await Promise.all(
                eligibleReceivers.map(async (receiver_sub) => {
                    try {
                        await send_push_notification_to_user_devices({
                            receiver_sub,
                            title: "🔥 This is trending",
                            body: `${post.dish_name?.trim()} is trending on GoMeal. Tap to cook it!`,
                            image_url: image_url ?? undefined,
                            data: {
                                type: "trending_post",
                                image_url: image_url ?? undefined,
                                post_id: post.id,
                                trend_rank: post.trend_rank,
                            },
                        });
                    } catch (error) {
                        console.error(
                            `[automated] => trending_push_error_${receiver_sub}`,
                            error
                        );
                    }
                })
            );

            // Mark the post after processing its recipients.
            await db.query(`
                UPDATE post
                SET last_trending_notification_at = NOW()
                WHERE id = $1
            `, [post.id]);

            console.log(`[automated] => trending_noti_sent_${post.id}`);
        } catch (error) {
            console.error("[automated] => trending_noti_error", error);
        }
    });
};


/** 
 * WE THINK YOU'LL LIKE:
 * - Selects recommendations individually for each user.
 * - Does not require posts to be globally trending.
 * - Uses taste embedding similarity and recent content.
*/
const RECOMMENDATION_USER_COOLDOWN_INTERVAL = "12 hours";
const RECOMMENDATION_SIMILARITY_THRESHOLD = 0.55;

/**
 * "We think you'll like" personalized recommendations.
 *
 * Runs every 30 minutes.
 *
 * Unlike global trending, candidate posts do NOT need a trend rank
 * or minimum trend score. Each user receives the best eligible post
 * matching their taste embedding.
 *
 * Rules:
 * - Similarity must exceed the configured threshold.
 * - Exclude the post's author.
 * - Only recommend recent posts (last 7 days).
 * - Exclude the same user/post recommendation if already sent.
 * - Maximum one recommendation per user per 12 hours.
 * - Choose at most one post per user per run.
 */
export const send_push_noti_we_think_youll_like = () => {
    cron.schedule("*/30 * * * *", async () => {
        try {
            console.log(
                "[automated] => recommendation_noti_started"
            );

            /*
             * DISTINCT ON chooses each user's highest-similarity
             * eligible post.
             *
             * This query intentionally has no trend_rank or trend_score
             * condition: recommendations are independent of trending.
             */
            const candidatesResult = await db.query(`
                SELECT DISTINCT ON (ue.user_sub)
                    ue.user_sub AS receiver_sub,
                    p.id AS post_id,
                    p.dish_name,
                    p.user_sub AS actor_sub,
                    1 - (ue.embedding <=> pe.embedding) AS similarity
                FROM user_embeddings ue
                JOIN post_embeddings pe
                    ON TRUE
                JOIN post p
                    ON p.id = pe.post_id
                WHERE ue.user_sub <> p.user_sub
                    AND 1 - (ue.embedding <=> pe.embedding) >
                        $1::float
                    AND p.created_at > NOW() - INTERVAL '7 days'
                    AND EXISTS (
                        SELECT 1
                        FROM push_tokens pt
                        WHERE pt.user_sub = ue.user_sub
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM notifications n
                        WHERE n.receiver_sub = ue.user_sub
                            AND n.post_id = p.id
                            AND n.action_type = 'recommendation'
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM notifications n
                        WHERE n.receiver_sub = ue.user_sub
                            AND n.action_type = 'recommendation'
                            AND n.created_at >
                                NOW() - INTERVAL '${RECOMMENDATION_USER_COOLDOWN_INTERVAL}'
                    )
                    AND p.status = 'active'
                    ${APPROVED_POST_FILTER}
                    ${blockedFilter("ue.user_sub", "p.user_sub")}
                ORDER BY
                    ue.user_sub,
                    (ue.embedding <=> pe.embedding) ASC,
                    p.created_at DESC
            `, [RECOMMENDATION_SIMILARITY_THRESHOLD]);

            if (candidatesResult.rows.length === 0) {
                console.log(
                    "[automated] => recommendation_noti_no_candidates"
                );
                return;
            }

            console.log(
                `[automated] => recommendation_candidates_${candidatesResult.rows.length}`
            );

            /*
             * Each row already represents one receiver and their
             * highest-similarity candidate.
             */
            for (const candidate of candidatesResult.rows) {
                try {
                    const image_url = await fetch_post_image_url(
                        candidate.post_id
                    );

                    const created = await create_notification({
                        receiver_sub: candidate.receiver_sub,
                        actor_sub: candidate.actor_sub,
                        action_type: "recommendation",
                        post_id: candidate.post_id,
                    });

                    if (!created) continue;

                    await send_push_notification_to_user_devices({
                        receiver_sub: candidate.receiver_sub,
                        title: "✨ We think you'll like this",
                        body: `${candidate.dish_name?.trim()} might be right up your alley. Tap to check it out!`,
                        image_url: image_url ?? undefined,
                        data: {
                            type: "recommended_post",
                            post_id: candidate.post_id,
                            image_url: image_url ?? undefined,
                            similarity: Number(
                                candidate.similarity
                            ),
                        },
                    });

                    console.log(
                        `[automated] => recommendation_sent_` +
                        `${candidate.receiver_sub}_post_${candidate.post_id}` +
                        `_similarity_${Number(candidate.similarity).toFixed(3)}`
                    );
                } catch (error) {
                    console.error(
                        `[automated] => recommendation_error_` +
                        `${candidate.receiver_sub}_post_${candidate.post_id}`,
                        error
                    );
                }
            }

            console.log(
                "[automated] => recommendation_noti_finished"
            );
        } catch (error) {
            console.error(
                "[automated] => recommendation_noti_error",
                error
            );
        }
    });
};


/**
 * Cron job that sends a one-time "Missed message" push for chat messages
 * the receiver hasn't read.
 *
 * Runs every 5 minutes. On each run:
 *   1. Claims every message that is unread, active, older than
 *      MISSED_MESSAGE_DELAY, newer than MISSED_MESSAGE_MAX_AGE, and not yet
 *      nudged, by stamping `missed_push_sent_at` in a single
 *      UPDATE ... RETURNING. Claiming before sending guarantees a message
 *      can never be nudged twice, even if two runs overlap.
 *   2. Skips messages the receiver has deleted for themselves.
 *   3. Resolves the receiver as the other participant in the conversation and
 *      groups claimed messages by (conversation, sender, receiver), so five
 *      unread messages from one person produce ONE push, not five.
 *   4. Sends a push to each of the receiver's devices:
 *        - 1 message:  "<name> messaged you."
 *        - N messages: "<name> sent you N messages."
 *
 * Delivery is at-most-once: a failed APNs send is logged and NOT retried,
 * because the message was already marked as nudged. A duplicate nudge is
 * worse than a missed one.
 *
 * The push uses `type: "missed_message"` (not "message") on purpose. The iOS
 * notification extension treats `type == "message"` as a chat message and
 * builds a sender avatar from the title, which here is the static text
 * "Missed message". Any other type falls through to a plain notification.
 *
 * Requires: messages.missed_push_sent_at (timestamp, nullable) and the partial
 * index idx_messages_missed_push. Existing unread messages should be
 * backfilled at migration time so the first run doesn't nudge old history.
 */
export const send_push_missed_message = () => {
    cron.schedule("*/5 * * * *", async () => {
        try {
            /**
             * Claim unread messages in a single UPDATE ... RETURNING so the same
             * message can never be nudged twice, then group per conversation so
             * 5 unread messages from one person produce ONE push.
             * The receiver is the other participant in conversation_participants.
             */
            const result = await db.query(`
                WITH unread AS (
                    SELECT m.id, m.conversation_id, m.sender_sub, m.sent_at,
                           m.missed_push_stage, cp.user_sub AS receiver_sub
                    FROM messages m
                    JOIN conversation_participants cp
                      ON cp.conversation_id = m.conversation_id
                     AND cp.user_sub <> m.sender_sub
                    WHERE m.is_read = false
                      AND m.status = 'active'
                      AND NOT ${muted_now("cp")}
                      AND NOT EXISTS (
                          SELECT 1 FROM message_deletions md
                          WHERE md.message_id = m.id
                            AND md.user_sub = cp.user_sub
                      )
                      ${blockedFilter("m.sender_sub", "cp.user_sub")}
                ),
                due AS (
                    SELECT
                        conversation_id, sender_sub, receiver_sub,
                        COUNT(*)::int AS missed_count,
                        MAX(missed_push_stage) AS last_stage,
                        CASE
                            WHEN MIN(sent_at) <= NOW() - INTERVAL '1 month' THEN 3
                            WHEN MIN(sent_at) <= NOW() - INTERVAL '14 days' THEN 2
                            WHEN MIN(sent_at) <= NOW() - INTERVAL '3 days' THEN 1
                            ELSE 0
                        END AS stage
                    FROM unread
                    GROUP BY conversation_id, sender_sub, receiver_sub
                ),
                claimed AS (
                    UPDATE messages m
                    SET missed_push_stage = d.stage,
                        missed_push_sent_at = NOW()
                    FROM unread u
                    JOIN due d
                      ON d.conversation_id = u.conversation_id
                     AND d.sender_sub = u.sender_sub
                     AND d.receiver_sub = u.receiver_sub
                    WHERE m.id = u.id
                      AND d.stage > d.last_stage
                      AND m.missed_push_stage < d.stage
                      AND m.is_read = false
                    RETURNING m.conversation_id, m.sender_sub,
                              d.receiver_sub, d.missed_count
                )
                SELECT DISTINCT conversation_id, sender_sub, receiver_sub, missed_count
                FROM claimed
            `);

            if (result.rows.length === 0) return;

            console.log(`[automated]=>missed_message_started_${result.rows.length}`);

            for (const row of result.rows) {
                try {
                    const sender_name = await get_user_profile_name(row.sender_sub);

                    // The sender's drawn avatar, or their profile photo if it isn't drawn yet.
                    const profile_image_url =
                        (await get_avatar_image(row.sender_sub)) ??
                        (await get_user_profile_image(row.sender_sub));

                    await create_system_notification(row.receiver_sub, "missed_message", {
                        actor_sub: row.sender_sub,
                        conversation_id: row.conversation_id,
                    });

                    getIO().to(row.receiver_sub).emit("missed-message-in-app", {
                        conversation_id: Number(row.conversation_id),
                        title: sender_name ?? "New message",
                        count: Number(row.missed_count),
                        profile_image_url: profile_image_url ?? null,
                    });

                    await send_push_notification_to_user_devices({
                        receiver_sub: row.receiver_sub,
                        image_url: profile_image_url ?? undefined,
                        title: "Missed message",
                        body: row.missed_count > 1
                            ? `${sender_name} sent you ${row.missed_count} messages.`
                            : `${sender_name} messaged you.`,
                        data: {
                            type: "missed_message",
                            sender_id: row.sender_sub,
                            conversation_id: String(row.conversation_id),
                        },
                    });
                } catch (e) {
                    // one bad token/user shouldn't stop the rest of the batch
                    console.error(`[automated]=>missed_message_error_${row.receiver_sub}_${e}`);
                }
            }

            console.log(`[automated]=>missed_message_finished`);
        } catch (e) {
            console.error(`[automated]=>missed_message_error_${e}`);
        }
    });
};

/**
 * The same for groups, at the same moments: 3 days, 14 days and a month after the
 * oldest message they have not seen.
 *
 * A group message has many receivers, so how far someone is in this is kept in
 * conversation_participants.missed_push_stage, and reading the group sets it back to 0.
 * One push per group, whoever sent the messages. Nobody who muted it gets one.
 */
export const send_push_missed_group_message = () => {
    cron.schedule("*/5 * * * *", async () => {
        try {
            const result = await db.query(`
                WITH due AS (
                    SELECT
                        cp.id, cp.conversation_id, cp.user_sub,
                        unseen.missed_count,
                        unseen.last_sender_sub,
                        CASE
                            WHEN unseen.oldest <= NOW() - INTERVAL '1 month' THEN 3
                            WHEN unseen.oldest <= NOW() - INTERVAL '14 days' THEN 2
                            WHEN unseen.oldest <= NOW() - INTERVAL '3 days' THEN 1
                            ELSE 0
                        END AS stage
                    FROM conversation_participants cp
                    JOIN conversations c ON c.id = cp.conversation_id AND c.type = 'group'
                    JOIN users u ON u.sub = cp.user_sub AND u.status = 'active'
                    CROSS JOIN LATERAL (
                        SELECT
                            COUNT(*)::int AS missed_count,
                            MIN(m.sent_at) AS oldest,
                            (ARRAY_AGG(m.sender_sub ORDER BY m.id DESC))[1] AS last_sender_sub
                        FROM messages m
                        WHERE m.conversation_id = cp.conversation_id
                          AND m.status = 'active'
                          AND m.message_type <> 'system'
                          AND m.sender_sub <> cp.user_sub
                          AND m.id > COALESCE(cp.last_read_message_id, 0)
                          AND m.sent_at >= cp.joined_at
                          ${blockedFilter("cp.user_sub", "m.sender_sub")}
                    ) unseen
                    WHERE cp.status = 'accepted'
                      AND NOT ${muted_now("cp")}
                      AND cp.missed_push_stage < 3
                      AND unseen.missed_count > 0
                )
                UPDATE conversation_participants cp
                SET missed_push_stage = due.stage
                FROM due
                WHERE cp.id = due.id AND due.stage > cp.missed_push_stage
                RETURNING cp.conversation_id, cp.user_sub AS receiver_sub,
                          due.missed_count, due.last_sender_sub
            `);

            for (const row of result.rows) {
                try {
                    const [group_name, sender_image] = await Promise.all([
                        get_group_title(row.conversation_id, row.receiver_sub),
                        get_avatar_image(row.last_sender_sub),
                    ]);
                    // One card per group, and it is about the last person who sent something
                    await db.query(
                        `UPDATE notifications SET status = 'expired'
                         WHERE receiver_sub = $1 AND conversation_id = $2
                           AND action_type = 'missed_message' AND actor_sub <> $3`,
                        [row.receiver_sub, row.conversation_id, row.last_sender_sub],
                    );

                    const profile_image_url =
                        sender_image ?? (await get_user_profile_image(row.last_sender_sub));

                    await create_system_notification(row.receiver_sub, "missed_message", {
                        actor_sub: row.last_sender_sub,
                        conversation_id: row.conversation_id,
                    });

                    getIO().to(row.receiver_sub).emit("missed-message-in-app", {
                        conversation_id: Number(row.conversation_id),
                        title: group_name,
                        count: Number(row.missed_count),
                        profile_image_url: profile_image_url ?? null,
                    });

                    await send_push_notification_to_user_devices({
                        receiver_sub: row.receiver_sub,
                        image_url: profile_image_url ?? undefined,
                        title: "Missed message",
                        body: row.missed_count > 1
                            ? `${row.missed_count} new messages in ${group_name}.`
                            : `1 new message in ${group_name}.`,
                        thread_id: `conversation-${row.conversation_id}`,
                        data: {
                            type: "missed_message",
                            sender_id: row.last_sender_sub,
                            conversation_id: String(row.conversation_id),
                        },
                    });
                } catch (e) {
                    console.error(`[automated]=>missed_group_message_error_${row.receiver_sub}_${e}`);
                }
            }
        } catch (e) {
            console.error(`[automated]=>missed_group_message_error_${e}`);
        }
    });
};

/**
 * A streak is alive while last_activity_date is yesterday: the user must post
 * before their local day ends or it resets. So "12 hours before the deadline"
 * is 12:00 local time.
 */
const STREAK_REMINDER_HOURS_LEFT = 12;      // send once this many hours remain in the user's local day
const STREAK_REMINDER_LAST_CALL_HOURS = 2;  // too late to be useful inside the final N hours

/**
 * Cron job that nudges users with a live streak who haven't posted today.
 *
 * Runs every 5 minutes. Each run claims, in one UPDATE ... RETURNING, every user who:
 *   - has an active streak in THEIR timezone: yesterday counted, or the only days
 *     missing since the last counted one have a post still in review,
 *   - hasn't posted today, counting a post that is still in review. If that post
 *     is rejected, they can be reminded again,
 *   - is inside the reminder window of their local day (12:00 to 22:00),
 *   - hasn't already been reminded today,
 *   - has at least one push token.
 *
 * Claiming (stamping streak_reminder_date) before sending guarantees one
 * reminder per user per day, even if two runs overlap. Delivery is
 * at-most-once: a failed send is logged, not retried.
 *
 * The window is open-ended on purpose (12:00 up to 22:00, not just 12:00 to
 * 12:05) so a user whose noon fell during server downtime still gets nudged
 * when it's back.
 *
 * The push uses type "streak_reminder" (NOT "message") so the iOS notification
 * extension doesn't treat it as a chat message.
 *
 * Requires: user_streaks.streak_reminder_date (see streak_reminder.sql) and
 * post_credit (see post_credit.sql). Add this import to the jobs file:
 *   import { get_user_streak, POSTED_TODAY_IN_REVIEW, STREAK_ALIVE } from "@/routes/user/streak";
 */
export const send_push_noti_streak_reminder = () => {
    cron.schedule("*/5 * * * *", async () => {
        try {
            const startHour = 24 - STREAK_REMINDER_HOURS_LEFT;
            const endHour = 24 - STREAK_REMINDER_LAST_CALL_HOURS;

            const result = await db.query(
                `
                UPDATE user_streaks s
                SET streak_reminder_date = (NOW() AT TIME ZONE s.timezone)::date
                WHERE s.current_streak > 0
                    AND s.last_activity_date < (NOW() AT TIME ZONE s.timezone)::date
                    AND ${STREAK_ALIVE}
                    AND NOT ${POSTED_TODAY_IN_REVIEW}
                    AND (
                        s.streak_reminder_date IS NULL
                        OR s.streak_reminder_date < (NOW() AT TIME ZONE s.timezone)::date
                    )
                    AND EXTRACT(HOUR FROM (NOW() AT TIME ZONE s.timezone)) >= $1
                    AND EXTRACT(HOUR FROM (NOW() AT TIME ZONE s.timezone)) <  $2
                    AND EXISTS (
                        SELECT 1 FROM push_tokens pt WHERE pt.user_sub = s.user_sub
                    )
                RETURNING s.user_sub
                `,
                [startHour, endHour]
            );

            if (result.rows.length === 0) return;

            console.log(`[automated]=>streak_reminder_started_${result.rows.length}`);

            for (const row of result.rows) {
                try {

                    const { streak } = await get_user_streak(row.user_sub);

                    await create_system_notification(row.user_sub, "streak_reminder");

                    await send_push_notification_to_user_devices({
                        receiver_sub: row.user_sub,
                        title: `🔥 Keep your ${streak.current_streak}-day streak alive`,
                        body: "Upload a meal to keep streak active",
                        data: {
                            type: "streak_reminder",
                            current_streak: streak.current_streak,
                        },
                    });

                } catch (e) {
                    // one bad token/user shouldn't stop the rest of the batch
                    console.error(`[automated]=>streak_reminder_error_${row.user_sub}_${e}`);
                }
            }

            console.log(`[automated]=>streak_reminder_finished`);
        } catch (e) {
            console.error(`[automated]=>streak_reminder_error_${e}`);
        }
    });
};


/**
 * Leaderboard progress pushes.
 *
 * Runs every 5 minutes. Ranks every active user who has a push token, compares
 * with the stored baseline, and sends at most one push plus one in-app card per
 * user per LEADERBOARD_COOLDOWN_INTERVAL:
 *
 *   - "top":  the user climbed to #1
 *   - "up":   the user's rank improved since the baseline
 *   - "down": the user's rank dropped since the baseline
 *
 * The baseline is the rank at their last notification.
 *
 * Users seen for the first time get a silent baseline (no push), so the first
 * run after deploy doesn't blast everyone.
 *
 * During the cooldown the baseline is left alone, so when it ends the user hears
 * about the net change, or nothing if they are back where they started.
 *
 * State is saved (claimed) before sending: at-most-once, same as the other jobs.
 * An advisory lock stops two overlapping runs (or two server instances) from
 * both processing the same users.
 *
 * Requires: user_leaderboard_state (see leaderboard_progress.sql) and
 * leaderboard_notifications.sql.
 */
const LEADERBOARD_JOB_LOCK_KEY = 123456;     // arbitrary, just unique per job
const LEADERBOARD_COOLDOWN_INTERVAL = "12 hours";

const display_name = (first: string | null, profile: string | null): string => {
    const name = first?.trim() || profile?.trim() || "there";
    return name.charAt(0).toUpperCase() + name.slice(1);
};

export const send_push_noti_leaderboard_progress = () => {
    cron.schedule("*/5 * * * *", async () => {
        const client = await db.connect();

        type Notify = {
            user_sub: string;
            kind: "top" | "up" | "down";
            name: string;
            rank: number;
            gained: number;
        };
        const toNotify: Notify[] = [];

        try {
            await client.query("BEGIN");

            const lock = await client.query(
                "SELECT pg_try_advisory_xact_lock($1) AS locked",
                [LEADERBOARD_JOB_LOCK_KEY]
            );
            if (!lock.rows[0].locked) {
                await client.query("ROLLBACK");
                return;
            }

            // Rank ALL active users, then keep only those we can actually notify.
            const result = await client.query(`
                WITH ranked AS (
                    SELECT
                        sub, first_name, profile_name,
                        ROW_NUMBER() OVER (ORDER BY ${LEADERBOARD_ORDER})::int AS rank
                    FROM users
                    WHERE status = 'active'
                )
                SELECT
                    r.sub, r.first_name, r.profile_name, r.rank,
                    s.baseline_rank,
                    COALESCE(
                        s.last_notified_at > NOW() - INTERVAL '${LEADERBOARD_COOLDOWN_INTERVAL}',
                        false
                    ) AS on_cooldown
                FROM ranked r
                LEFT JOIN user_leaderboard_state s ON s.user_sub = r.sub
                WHERE EXISTS (
                    SELECT 1 FROM push_tokens pt WHERE pt.user_sub = r.sub
                )
            `);

            if (result.rows.length === 0) {
                await client.query("ROLLBACK");
                return;
            }

            const subs: string[] = [];
            const baselines: number[] = [];
            const tops: boolean[] = [];
            const notified: boolean[] = [];

            for (const row of result.rows) {
                const isNew = row.baseline_rank === null;

                let kind: "top" | "up" | "down" | null = null;
                let gained = 0;

                if (!isNew) {
                    const previousRank = row.baseline_rank;

                    if (row.rank < previousRank) {
                        gained = previousRank - row.rank;

                        // Reached the top of the leaderboard
                        if (row.rank === 1) {
                            kind = "top";
                        } else {
                            kind = "up";
                        }
                    } else if (row.rank > previousRank) {
                        gained = row.rank - previousRank;
                        kind = "down";
                    }
                }

                // Too soon since the last one: keep the old baseline so the
                // change is still there to report once the cooldown ends.
                const held = kind !== null && row.on_cooldown;
                if (held) kind = null;

                subs.push(row.sub);
                baselines.push(held ? row.baseline_rank : row.rank);
                tops.push(row.rank === 1);
                notified.push(kind !== null);

                if (kind) {
                    console.log(
                        `[automated]=>leaderboard_${kind}_user_${row.sub}` +
                        `_previous_${row.baseline_rank}_current_${row.rank}`
                    );
                    toNotify.push({
                        user_sub: row.sub,
                        kind,
                        name: display_name(row.first_name, row.profile_name),
                        rank: row.rank,
                        gained,
                    });
                }
            }

            await client.query(
                `
                INSERT INTO user_leaderboard_state
                    (user_sub, baseline_rank, is_top, last_notified_at, updated_at)
                SELECT u.user_sub, u.baseline_rank, u.is_top,
                       CASE WHEN u.notified THEN NOW() END, NOW()
                FROM unnest($1::varchar[], $2::int[], $3::bool[], $4::bool[])
                    AS u(user_sub, baseline_rank, is_top, notified)
                ON CONFLICT (user_sub) DO UPDATE SET
                    baseline_rank    = EXCLUDED.baseline_rank,
                    is_top           = EXCLUDED.is_top,
                    last_notified_at = COALESCE(EXCLUDED.last_notified_at,
                    user_leaderboard_state.last_notified_at),
                    updated_at       = NOW()
                `,
                [subs, baselines, tops, notified]
            );

            await client.query("COMMIT");
        } catch (e) {
            await client.query("ROLLBACK").catch(() => {});
            console.error(`[automated]=>leaderboard_progress_error_${e}`);
            return;
        } finally {
            client.release();
        }

        if (toNotify.length === 0) return;

        console.log(`[automated]=>leaderboard_progress_started_${toNotify.length}`);

        for (const n of toNotify) {
            try {
                // Saved first so the push badge count includes it.
                await create_system_notification(n.user_sub, "leaderboard", {
                    leaderboard: { kind: n.kind, rank: n.rank },
                });

                await send_push_notification_to_user_devices({
                    receiver_sub: n.user_sub,

                    ...(n.kind === "top"
                        ? {
                            title: "🌟 You're #1!",
                            body: "You're now the top cook on GoMeal! Keep cooking to defend your spot.",
                        }
                        : n.kind === "up"
                        ? {
                            title: "🚀 You moved up!",
                            body: "Hey, you moved up the leaderboard! Keep cooking to reach the top.",
                        }
                        : {
                            title: "📉 You moved down",
                            body: "You moved down the leaderboard. Keep cooking to climb back up!",
                        }),

                    data: {
                        type: "leaderboard_progress_message",
                        rank: n.rank,
                    },
                });
            } catch (e) {
                // one bad token/user shouldn't stop the rest of the batch
                console.error(`[automated]=>leaderboard_progress_push_error_${n.user_sub}_${e}`);
            }
        }

        console.log(`[automated]=>leaderboard_progress_finished`);
    });
};
