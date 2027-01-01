import cron from "node-cron";
import db from "@/services/db";
import { PoolClient } from "pg";
import {
    Notification,
    MessageNotificationCard,
    NotificationCard,
    CreateNotificationParams,
    TrendNotificationCard,
    PostNotifType,
    POST_NOTIF_TYPES,
    GroupedPostNotificationCard,
    RecommendationNotificationCard,
    NotificationActionType,
    SystemNotifType,
    SYSTEM_NOTIF_TYPES,
    StreakReminderNotificationCard,
    MissedMessageNotificationCard,
    CookingReminderNotificationCard,
    LeaderboardNotificationCard,
    LeaderboardChange,
    ContentRemovedNotificationCard,
    RemovedContent,
    CommentNotificationCard,
    CommentLikeNotificationCard,
} from "@/types/notification.types";
import { can_send_notification } from "./notification_settings";
import { blockedFilter, is_user_blocked } from "./block";
import { STREAK_ALIVE } from "./streak";


/**
 * Pagination cursor.
 *
 * created_at is `timestamp without time zone`, so the cursor is a fixed-width
 * string produced by Postgres (microsecond precision) and compared back as
 * ::timestamp. It never passes through a JS Date, so there is no time zone
 * shift and no precision loss. Fixed width means plain string comparison sorts
 * the same way as the timestamps do.
 */
const cursor_sql = (col: string) => `to_char(${col}, 'YYYY-MM-DD HH24:MI:SS.US')`;

type WithCursor<T> = T & { cursor_ts: string };


const upsert_post_notification = async (
    runner: PoolClient | typeof db,
    type: PostNotifType,
    receiver_sub: string,
    actor_sub: string,
    post_id: number,
    conversation_id: number | null
): Promise<Notification | null> => {
    const result = await runner.query(
        `INSERT INTO notifications (
            receiver_sub, actor_sub, action_type, post_id, conversation_id, is_read, status, created_at
        ) VALUES ($1, $2, $3, $4, $5, false, 'active', NOW())
        ON CONFLICT (receiver_sub, actor_sub, action_type, post_id)
        WHERE action_type = '${type}' AND post_id IS NOT NULL
        DO UPDATE SET is_read = false, status = 'active', created_at = NOW()
        WHERE notifications.status <> 'active'
        RETURNING *`,
        [receiver_sub, actor_sub, type, post_id, conversation_id]
    );
    return (result.rows[0] as Notification) ?? null;
};


// notification
export const create_notification = async ({
    receiver_sub,
    actor_sub,
    action_type,
    post_id = null,
    conversation_id = null,
    comment_id = null,
}: CreateNotificationParams, client?: PoolClient): Promise<Notification | null> => {
    if (receiver_sub === actor_sub) return null;

    const runner = client ?? db;

    const canNotify = await can_send_notification(receiver_sub, action_type, client);
    if (!canNotify) return null;

    if (await is_user_blocked(receiver_sub, actor_sub)) return null;

    try {
        if (post_id !== null && (POST_NOTIF_TYPES as readonly string[]).includes(action_type)) {
            return await upsert_post_notification(
                runner, action_type as PostNotifType,
                receiver_sub, actor_sub, post_id, conversation_id
            );
        }

        if (action_type === "comment" || action_type === "reply") {
            if (comment_id === null) return null;

            const result = await runner.query(
                `INSERT INTO notifications (
                    receiver_sub, actor_sub, action_type, post_id, comment_id
                ) VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (receiver_sub, comment_id)
                WHERE comment_id IS NOT NULL
                DO NOTHING
                RETURNING *`,
                [receiver_sub, actor_sub, action_type, post_id, comment_id]
            );
            return (result.rows[0] as Notification) ?? null;
        }

        if (action_type === "comment_like") {
            if (comment_id === null) return null;

            // Nothing comes back for a like that was taken away and given again
            const result = await runner.query(
                `INSERT INTO notifications (
                    receiver_sub, actor_sub, action_type, post_id, liked_comment_id
                ) VALUES ($1, $2, 'comment_like', $3, $4)
                ON CONFLICT (receiver_sub, actor_sub, liked_comment_id)
                WHERE liked_comment_id IS NOT NULL
                DO UPDATE SET is_read = false, status = 'active', created_at = NOW()
                WHERE notifications.status <> 'active'
                RETURNING *`,
                [receiver_sub, actor_sub, post_id, comment_id]
            );
            return (result.rows[0] as Notification) ?? null;
        }

        if (action_type === "message" && conversation_id !== null) {
            const result = await runner.query(
                `INSERT INTO notifications (
                    receiver_sub, actor_sub, action_type, post_id, conversation_id, is_read, status, created_at
                ) VALUES ($1, $2, $3, $4, $5, false, 'active', NOW())
                ON CONFLICT (receiver_sub, actor_sub, action_type, conversation_id)
                WHERE action_type = 'message' AND conversation_id IS NOT NULL
                DO UPDATE SET
                    is_read = false,
                    status = 'active',
                    created_at = NOW()
                RETURNING *`,
                [receiver_sub, actor_sub, action_type, post_id, conversation_id]
            );
            return (result.rows[0] as Notification) ?? null;
        }

        const result = await runner.query(
            `INSERT INTO notifications (
                receiver_sub, actor_sub, action_type, post_id, conversation_id
            ) VALUES ($1, $2, $3, $4, $5)
            RETURNING *`,
            [receiver_sub, actor_sub, action_type, post_id, conversation_id]
        );
        return (result.rows[0] as Notification) ?? null;

    } catch (err) {
        console.error("Error creating notification:", err);
        return null;
    }
};


/**
 * In-app cards for server-generated notifications. Separate from
 * create_notification on purpose: those have no actor, so the
 * receiver === actor guard and can_send_notification (a per-action user
 * setting) don't apply. The cron jobs already decide who gets what.
 *
 * cooking_reminder / streak_reminder: one card per user, refreshed in place.
 * missed_message: one card per (receiver, sender, conversation).
 * leaderboard: one card per user, showing their latest rank change.
 * content_removed: one card per rejected post, comment, bio or website.
 */
export const create_system_notification = async (
    receiver_sub: string,
    action_type: SystemNotifType,
    opts: {
        actor_sub?: string | null;
        conversation_id?: number | null;
        leaderboard?: { kind: LeaderboardChange; rank: number };
        removed?: {
            moderation_id: number;
            content: RemovedContent;
            reason: string;
            post_id: number | null;
        };
    } = {},
    client?: PoolClient,
): Promise<Notification | null> => {
    // action_type is interpolated into SQL below (partial-index inference needs a
    // literal), so refuse anything that isn't a known system type.
    if (!(SYSTEM_NOTIF_TYPES as readonly string[]).includes(action_type)) return null;

    const runner = client ?? db;
    const actor_sub = opts.actor_sub ?? null;
    const conversation_id = opts.conversation_id ?? null;

    try {
        if (action_type === "missed_message") {
            if (!actor_sub || conversation_id === null) return null;
            if (await is_user_blocked(receiver_sub, actor_sub)) return null;

            const result = await runner.query(
                `INSERT INTO notifications (
                    receiver_sub, actor_sub, action_type, conversation_id, is_read, status, created_at
                ) VALUES ($1, $2, 'missed_message', $3, false, 'active', NOW())
                ON CONFLICT (receiver_sub, actor_sub, conversation_id)
                WHERE action_type = 'missed_message' AND conversation_id IS NOT NULL
                DO UPDATE SET is_read = false, status = 'active', created_at = NOW()
                RETURNING *`,
                [receiver_sub, actor_sub, conversation_id]
            );
            return (result.rows[0] as Notification) ?? null;
        }

        if (action_type === "leaderboard") {
            if (!opts.leaderboard) return null;

            const result = await runner.query(
                `INSERT INTO notifications (
                    receiver_sub, actor_sub, action_type, leaderboard_kind, leaderboard_rank,
                    is_read, status, created_at
                ) VALUES ($1, NULL, 'leaderboard', $2, $3, false, 'active', NOW())
                ON CONFLICT (receiver_sub)
                WHERE action_type = 'leaderboard'
                DO UPDATE SET
                    leaderboard_kind = EXCLUDED.leaderboard_kind,
                    leaderboard_rank = EXCLUDED.leaderboard_rank,
                    is_read = false,
                    status = 'active',
                    created_at = NOW()
                RETURNING *`,
                [receiver_sub, opts.leaderboard.kind, opts.leaderboard.rank]
            );
            return (result.rows[0] as Notification) ?? null;
        }

        if (action_type === "content_removed") {
            if (!opts.removed) return null;
            const { moderation_id, content, reason, post_id } = opts.removed;

            const result = await runner.query(
                `INSERT INTO notifications (
                    receiver_sub, actor_sub, action_type, post_id,
                    moderation_id, removed_content, removal_reason,
                    is_read, status, created_at
                ) VALUES ($1, NULL, 'content_removed', $2, $3, $4, $5, false, 'active', NOW())
                ON CONFLICT (moderation_id)
                WHERE moderation_id IS NOT NULL
                DO UPDATE SET removal_reason = EXCLUDED.removal_reason
                RETURNING *`,
                [receiver_sub, post_id, moderation_id, content, reason]
            );
            return (result.rows[0] as Notification) ?? null;
        }

        const result = await runner.query(
            `INSERT INTO notifications (
                receiver_sub, actor_sub, action_type, is_read, status, created_at
            ) VALUES ($1, NULL, '${action_type}', false, 'active', NOW())
            ON CONFLICT (receiver_sub)
            WHERE action_type = '${action_type}'
            DO UPDATE SET is_read = false, status = 'active', created_at = NOW()
            RETURNING *`,
            [receiver_sub]
        );
        return (result.rows[0] as Notification) ?? null;
    } catch (err) {
        console.error("Error creating system notification:", err);
        return null;
    }
};


export const delete_notification = async (
    receiver_sub: string,
    action_type: NotificationActionType,
    post_id?: number | null,
    conversation_id?: number | null,
    moderation_id?: number | null,
    comment_id?: number | null,
): Promise<boolean> => {
    const usesConversation = action_type === "message" || action_type === "missed_message";
    const usesComment = action_type === "comment" || action_type === "reply" || action_type === "comment_like";
    const isSingleton =
        action_type === "cooking_reminder" ||
        action_type === "streak_reminder" ||
        action_type === "leaderboard";

    if (usesConversation) {
        if (!Number.isInteger(conversation_id) || conversation_id! <= 0) return false;
    } else if (action_type === "content_removed") {
        if (!Number.isInteger(moderation_id) || moderation_id! <= 0) return false;
    } else if (usesComment) {
        if (!Number.isInteger(comment_id) || comment_id! <= 0) return false;
    } else if (!isSingleton) {
        if (!Number.isInteger(post_id) || post_id! <= 0) return false;
    }

    const result = await db.query(
        `UPDATE notifications
         SET status = 'pending_delete',
             status_created_on = NOW()
         WHERE receiver_sub = $1
           AND action_type = $2
           AND status = 'active'
           AND (
               ($2 IN ('message', 'missed_message') AND conversation_id = $3)
               OR
               ($2 IN ('cooking_reminder', 'streak_reminder', 'leaderboard'))
               OR
               ($2 = 'content_removed' AND moderation_id = $5)
               OR
               ($2 IN ('comment', 'reply') AND comment_id = $6)
               OR
               ($2 = 'comment_like' AND liked_comment_id = $6)
               OR
               ($2 NOT IN ('message', 'missed_message', 'cooking_reminder', 'streak_reminder', 'leaderboard', 'content_removed', 'comment', 'reply', 'comment_like')
                    AND post_id = $4)
           )
         RETURNING id`,
        [
            receiver_sub,
            action_type,
            conversation_id ?? null,
            post_id ?? null,
            moderation_id ?? null,
            comment_id ?? null,
        ],
    );

    return result.rowCount !== null && result.rowCount > 0;
};


// For the cards that group people, from a CTE named r with rn = 1 for the newest
const NEWEST_ACTORS = `
    JSON_AGG(
        JSON_BUILD_OBJECT(
            'sub',             r.sub,
            'badge',           r.badge,
            'avatar',          r.avatar,
            'xp',              r.xp,
            'profile_name',    r.profile_name,
            'firstName',       r.first_name,
            'lastName',        r.last_name,
            'profile_img_url', r.profile_img_url
        )
        ORDER BY r.rn
    ) FILTER (WHERE r.rn <= 5) AS actors
`;

// like / cook / star: one card per post. The date filter goes in HAVING (on the
// group's newest date), not in the CTE, so actor_count and the actors list
// are not distorted by paging.
const get_grouped_post_notifications = async (
    receiver_sub: string,
    type: "like" | "cook" | "star",
    before: string | null,
    limit: number,
): Promise<WithCursor<GroupedPostNotificationCard>[]> => {
    const result = await db.query(
        `WITH ranked AS (
            SELECT
                n.post_id, n.is_read, n.created_at,
                u.sub, u.badge, u.avatar, u.xp, u.profile_name,
                u.first_name, u.last_name, u.profile_img_url,
                ROW_NUMBER() OVER (PARTITION BY n.post_id ORDER BY n.created_at DESC) AS rn
            FROM notifications n
            JOIN users u ON u.sub = n.actor_sub
            WHERE n.receiver_sub = $1
                AND n.action_type = $2
                AND n.status      = 'active'
                AND u.status      = 'active'
                ${blockedFilter("$1", "n.actor_sub")}
        )
        SELECT
            r.post_id,
            COUNT(*)::int                AS actor_count,
            MAX(r.created_at)            AS created_at,
            ${cursor_sql("MAX(r.created_at)")} AS cursor_ts,
            BOOL_AND(r.is_read)          AS is_read,
            ${NEWEST_ACTORS},
            p.dish_name,
            p.image_url  AS dish_media_url,
            p.media_type AS dish_media_type
        FROM ranked r
        JOIN post p ON p.id = r.post_id AND p.status = 'active'
        GROUP BY r.post_id, p.dish_name, p.image_url, p.media_type
        HAVING ($3::timestamp IS NULL OR MAX(r.created_at) < $3::timestamp)
        ORDER BY MAX(r.created_at) DESC
        LIMIT $4`,
        [receiver_sub, type, before, limit]
    );
    return result.rows as WithCursor<GroupedPostNotificationCard>[];
};


export const get_notifications_trend = async (
    receiver_sub: string,
    before: string | null,
    limit: number,
): Promise<WithCursor<TrendNotificationCard>[]> => {
    const result = await db.query(
        `SELECT
            n.post_id,
            n.is_read,
            n.created_at,
            ${cursor_sql("n.created_at")} AS cursor_ts,
            u.avatar         AS actor_avatar,
            u.profile_name   AS actor_profile_name,
            p.dish_name,
            p.image_url      AS dish_media_url,
            p.media_type     AS dish_media_type,
            p.trend_rank     AS trend_rank
        FROM notifications n
        JOIN users u ON u.sub = n.actor_sub
        JOIN post  p ON p.id  = n.post_id
        WHERE n.receiver_sub = $1
            AND n.action_type = 'trend'
            AND n.status      = 'active'
            AND ($2::timestamp IS NULL OR n.created_at < $2::timestamp)
            ${blockedFilter("$1", "n.actor_sub")}
        ORDER BY n.created_at DESC
        LIMIT $3`,
        [receiver_sub, before, limit],
    );

    return (result.rows as WithCursor<TrendNotificationCard>[]).map((row) => ({
        post_id:            row.post_id,
        is_read:            row.is_read,
        created_at:         row.created_at,
        cursor_ts:          row.cursor_ts,
        actor_avatar:       row.actor_avatar,
        actor_profile_name: row.actor_profile_name,
        dish_name:          row.dish_name,
        dish_media_url:     row.dish_media_url,
        dish_media_type:    row.dish_media_type,
        trend_rank:         row.trend_rank,
    }));
};


export const get_notifications_recommendation = async (
    receiver_sub: string,
    before: string | null,
    limit: number,
): Promise<WithCursor<RecommendationNotificationCard>[]> => {
    const result = await db.query(
        `SELECT
            n.post_id,
            n.is_read,
            n.created_at,
            ${cursor_sql("n.created_at")} AS cursor_ts,
            p.dish_name,
            p.image_url AS dish_media_url,
            p.media_type AS dish_media_type
        FROM notifications n
        JOIN post p ON p.id = n.post_id
        WHERE n.receiver_sub = $1
            AND n.action_type = 'recommendation'
            AND n.status = 'active'
            AND p.status = 'active'
            AND ($2::timestamp IS NULL OR n.created_at < $2::timestamp)
        ORDER BY n.created_at DESC
        LIMIT $3`,
        [receiver_sub, before, limit],
    );

    return result.rows as WithCursor<RecommendationNotificationCard>[];
};


// DISTINCT ON forces ORDER BY conversation_id, so wrap it and re-sort by date
// before applying LIMIT.
export const get_notifications_message = async (
    receiver_sub: string,
    before: string | null,
    limit: number,
): Promise<WithCursor<MessageNotificationCard>[]> => {
    const result = await db.query(
        `SELECT x.*, ${cursor_sql("x.created_at")} AS cursor_ts
         FROM (
            SELECT DISTINCT ON (n.conversation_id)
                n.conversation_id,
                n.created_at,
                n.is_read,
                u.sub             AS user_sub,
                u.avatar          AS actor_avatar,
                u.profile_name    AS actor_profile_name,
                c.type = 'group'  AS is_group,
                c.name            AS group_name,
                m.content
            FROM notifications n
            JOIN users    u ON u.sub = n.actor_sub
            JOIN conversations c ON c.id = n.conversation_id
            JOIN messages m ON m.conversation_id = n.conversation_id
                            AND m.sender_sub     = n.actor_sub
            WHERE n.receiver_sub = $1
                AND n.action_type  = 'message'
                AND n.status       = 'active'
                AND ($2::timestamp IS NULL OR n.created_at < $2::timestamp)
                ${blockedFilter("$1", "n.actor_sub")}
            ORDER BY n.conversation_id, n.created_at DESC
         ) x
         ORDER BY x.created_at DESC
         LIMIT $3`,
        [receiver_sub, before, limit],
    );

    return (result.rows as WithCursor<MessageNotificationCard>[]).map((row) => ({
        conversation_id:    row.conversation_id,
        is_read:            row.is_read,
        created_at:         row.created_at,
        cursor_ts:          row.cursor_ts,
        actor_avatar:       row.actor_avatar,
        actor_profile_name: row.actor_profile_name,
        content:            row.content,
        user_sub:           row.user_sub,
        is_group:           row.is_group,
        group_name:         row.group_name,
    }));
};

export const mark_notifications_read = async (receiver_sub: string): Promise<void> => {
    await db.query(
        `UPDATE notifications SET is_read = true WHERE receiver_sub = $1 AND is_read = false`,
        [receiver_sub]
    );
};

export const get_unread_notification_count = async (user_sub: string): Promise<number> => {
    const result = await db.query(
        `SELECT COUNT(DISTINCT (action_type, COALESCE(moderation_id, comment_id, liked_comment_id, post_id, conversation_id)))::int AS count
         FROM notifications
         WHERE receiver_sub = $1 AND is_read = false AND status = 'active'`,
        [user_sub]
    );
    return result.rows[0]?.count ?? 0;
};


// Singletons are not paginated; they are only returned on the first page.
export const get_notifications_cooking_reminder = async (
    receiver_sub: string
): Promise<CookingReminderNotificationCard[]> => {
    const result = await db.query(
        `SELECT
            n.is_read,
            n.created_at,
            to_char(ns.cooking_reminder_time, 'HH24:MI') AS reminder_time
        FROM notifications n
        LEFT JOIN notification_settings ns ON ns.user_sub = n.receiver_sub
        WHERE n.receiver_sub = $1
            AND n.action_type = 'cooking_reminder'
            AND n.status = 'active'
        ORDER BY n.created_at DESC`,
        [receiver_sub]
    );

    return result.rows as CookingReminderNotificationCard[];
};

/**
 * Stays in the list after the streak is lost, with is_alive = false so the app
 * can say it ended instead of asking the user to save it. An upload expires the
 * card (record_post_upload). current_streak is read live; after a missed day it
 * still holds the lost streak's length until the next upload.
 */
export const get_notifications_streak_reminder = async (
    receiver_sub: string
): Promise<StreakReminderNotificationCard[]> => {
    const result = await db.query(
        `SELECT
            n.is_read,
            n.created_at,
            s.current_streak,
            ${STREAK_ALIVE} AS is_alive
        FROM notifications n
        JOIN user_streaks s ON s.user_sub = n.receiver_sub
        CROSS JOIN LATERAL (
            SELECT (NOW() AT TIME ZONE s.timezone)::date AS today
        ) t
        WHERE n.receiver_sub = $1
            AND n.action_type = 'streak_reminder'
            AND n.status = 'active'
            AND s.current_streak > 0
        ORDER BY n.created_at DESC`,
        [receiver_sub]
    );

    return result.rows as StreakReminderNotificationCard[];
};

export const get_notifications_leaderboard = async (
    receiver_sub: string
): Promise<LeaderboardNotificationCard[]> => {
    const result = await db.query(
        `SELECT
            n.is_read,
            n.created_at,
            n.leaderboard_kind AS kind,
            n.leaderboard_rank AS rank
        FROM notifications n
        WHERE n.receiver_sub = $1
            AND n.action_type = 'leaderboard'
            AND n.status = 'active'
        ORDER BY n.created_at DESC`,
        [receiver_sub]
    );

    return result.rows as LeaderboardNotificationCard[];
};

export const get_notifications_missed_message = async (
    receiver_sub: string,
    before: string | null,
    limit: number,
): Promise<WithCursor<MissedMessageNotificationCard>[]> => {
    const result = await db.query(
        `SELECT
            n.conversation_id,
            n.created_at,
            ${cursor_sql("n.created_at")} AS cursor_ts,
            n.is_read,
            u.sub             AS user_sub,
            u.avatar          AS actor_avatar,
            u.profile_name    AS actor_profile_name,
            c.type = 'group'  AS is_group,
            c.name            AS group_name,
            mc.missed_count
        FROM notifications n
        JOIN users u ON u.sub = n.actor_sub
        JOIN conversations c ON c.id = n.conversation_id
        LEFT JOIN conversation_participants me
            ON me.conversation_id = c.id AND me.user_sub = $1
        CROSS JOIN LATERAL (
            -- In a group it is everything they have not seen, of anyone
            SELECT COUNT(*)::int AS missed_count
            FROM messages m
            WHERE m.conversation_id = n.conversation_id
              AND m.status = 'active'
              AND CASE WHEN c.type = 'group'
                  THEN m.sender_sub <> $1
                       AND m.message_type <> 'system'
                       AND m.id > COALESCE(me.last_read_message_id, 0)
                       AND m.sent_at >= me.joined_at
                  ELSE m.sender_sub = n.actor_sub AND m.is_read = false
              END
        ) mc
        WHERE n.receiver_sub = $1
            AND n.action_type = 'missed_message'
            AND n.status = 'active'
            AND u.status = 'active'
            AND mc.missed_count > 0
            AND ($2::timestamp IS NULL OR n.created_at < $2::timestamp)
            ${blockedFilter("$1", "n.actor_sub")}
        ORDER BY n.created_at DESC
        LIMIT $3`,
        [receiver_sub, before, limit],
    );

    return result.rows as WithCursor<MissedMessageNotificationCard>[];
};

// No approval or status filter on the post: a removed post must still show here.
export const get_notifications_content_removed = async (
    receiver_sub: string,
    before: string | null,
    limit: number,
): Promise<WithCursor<ContentRemovedNotificationCard>[]> => {
    const result = await db.query(
        `SELECT
            n.moderation_id::int AS moderation_id,
            n.created_at,
            ${cursor_sql("n.created_at")} AS cursor_ts,
            n.is_read,
            n.removed_content AS content,
            n.removal_reason  AS reason,
            p.dish_name
        FROM notifications n
        LEFT JOIN post p ON p.id = n.post_id
        WHERE n.receiver_sub = $1
            AND n.action_type = 'content_removed'
            AND n.status = 'active'
            AND ($2::timestamp IS NULL OR n.created_at < $2::timestamp)
        ORDER BY n.created_at DESC
        LIMIT $3`,
        [receiver_sub, before, limit],
    );

    return result.rows as WithCursor<ContentRemovedNotificationCard>[];
};

export const get_notifications_comment = async (
    receiver_sub: string,
    type: "comment" | "reply",
    before: string | null,
    limit: number,
): Promise<WithCursor<CommentNotificationCard>[]> => {
    const result = await db.query(
        `SELECT
            n.comment_id::int        AS comment_id,
            c.parent_comment_id::int AS parent_comment_id,
            n.post_id,
            n.created_at,
            ${cursor_sql("n.created_at")} AS cursor_ts,
            n.is_read,
            u.sub          AS user_sub,
            u.avatar       AS actor_avatar,
            u.profile_name AS actor_profile_name,
            c.content,
            p.dish_name,
            p.image_url    AS dish_media_url,
            p.media_type   AS dish_media_type
        FROM notifications n
        JOIN users    u ON u.sub = n.actor_sub AND u.status = 'active'
        JOIN comments c ON c.id  = n.comment_id AND c.deleted_at IS NULL
        JOIN post     p ON p.id  = n.post_id AND p.status = 'active'
        WHERE n.receiver_sub = $1
            AND n.action_type = $2
            AND n.status      = 'active'
            AND ($3::timestamp IS NULL OR n.created_at < $3::timestamp)
            ${blockedFilter("$1", "n.actor_sub")}
        ORDER BY n.created_at DESC
        LIMIT $4`,
        [receiver_sub, type, before, limit],
    );

    return result.rows as WithCursor<CommentNotificationCard>[];
};


/** One card per comment of this user, for everyone who liked it. Dated like the cards of a post. */
export const get_notifications_comment_like = async (
    receiver_sub: string,
    before: string | null,
    limit: number,
): Promise<WithCursor<CommentLikeNotificationCard>[]> => {
    const result = await db.query(
        `WITH ranked AS (
            SELECT
                n.liked_comment_id, n.is_read, n.created_at,
                u.sub, u.badge, u.avatar, u.xp, u.profile_name,
                u.first_name, u.last_name, u.profile_img_url,
                ROW_NUMBER() OVER (PARTITION BY n.liked_comment_id ORDER BY n.created_at DESC, n.id DESC) AS rn
            FROM notifications n
            JOIN users u ON u.sub = n.actor_sub AND u.status = 'active'
            WHERE n.receiver_sub = $1
                AND n.action_type = 'comment_like'
                AND n.status      = 'active'
                ${blockedFilter("$1", "n.actor_sub")}
        )
        SELECT
            c.id::int                    AS comment_id,
            c.content,
            c.post_id,
            COUNT(*)::int                AS actor_count,
            MAX(r.created_at)            AS created_at,
            ${cursor_sql("MAX(r.created_at)")} AS cursor_ts,
            BOOL_AND(r.is_read)          AS is_read,
            ${NEWEST_ACTORS},
            p.dish_name,
            p.image_url  AS dish_media_url,
            p.media_type AS dish_media_type
        FROM ranked r
        JOIN comments c ON c.id = r.liked_comment_id AND c.deleted_at IS NULL
        JOIN post     p ON p.id = c.post_id AND p.status = 'active'
        GROUP BY c.id, p.id
        HAVING ($2::timestamp IS NULL OR MAX(r.created_at) < $2::timestamp)
        ORDER BY MAX(r.created_at) DESC
        LIMIT $3`,
        [receiver_sub, before, limit]
    );

    return result.rows as WithCursor<CommentLikeNotificationCard>[];
};


const DATED_TYPES = [
    "like",
    "star",
    "message",
    "cook",
    "trend",
    "recommendation",
    "missed_message",
    "content_removed",
    "comment",
    "reply",
    "comment_like",
] as const;

export type NotificationPage = {
    notifications: NotificationCard;
    nextCursor: string | null;
    hasMore: boolean;
    /** Real total across all pages. Only set on the first page (no cursor). */
    unread_count?: number;
};

/**
 * Keyset-paginated notifications.
 *
 * Each source returns its newest `limit + 1` rows older than the cursor. All
 * sources are merged by cursor_ts, the top `limit` are kept, and the last
 * kept item's cursor_ts is the next cursor. Taking limit + 1 from every
 * source guarantees no row that belongs on this page is missed, and the extra
 * row tells us whether another page exists.
 */
export const get_notifications_page = async (
    receiver_sub: string,
    limit: number,
    before: string | null,
): Promise<NotificationPage> => {
    const n = limit + 1;
    const isFirstPage = before === null;

    const [
        like,
        message,
        cook,
        trend,
        star,
        recommendation,
        missed_message,
        content_removed,
        comment,
        reply,
        comment_like,
        cooking_reminder,
        streak_reminder,
        leaderboard,
        unread_count,
    ] = await Promise.all([
        get_grouped_post_notifications(receiver_sub, "like", before, n),
        get_notifications_message(receiver_sub, before, n),
        get_grouped_post_notifications(receiver_sub, "cook", before, n),
        get_notifications_trend(receiver_sub, before, n),
        get_grouped_post_notifications(receiver_sub, "star", before, n),
        get_notifications_recommendation(receiver_sub, before, n),
        get_notifications_missed_message(receiver_sub, before, n),
        get_notifications_content_removed(receiver_sub, before, n),
        get_notifications_comment(receiver_sub, "comment", before, n),
        get_notifications_comment(receiver_sub, "reply", before, n),
        get_notifications_comment_like(receiver_sub, before, n),
        isFirstPage ? get_notifications_cooking_reminder(receiver_sub) : Promise.resolve([]),
        isFirstPage ? get_notifications_streak_reminder(receiver_sub) : Promise.resolve([]),
        isFirstPage ? get_notifications_leaderboard(receiver_sub) : Promise.resolve([]),
        isFirstPage ? get_unread_notification_count(receiver_sub) : Promise.resolve(undefined),
    ]);

    const sources = { like, message, cook, trend, star, recommendation, missed_message, content_removed, comment, reply, comment_like };

    const merged = DATED_TYPES.flatMap((type) =>
        (sources[type] as WithCursor<Record<string, unknown>>[]).map((item) => ({ type, item })),
    ).sort((a, b) =>
        a.item.cursor_ts < b.item.cursor_ts ? 1 : a.item.cursor_ts > b.item.cursor_ts ? -1 : 0,
    );

    const page = merged.slice(0, limit);
    const hasMore = merged.length > limit;
    const last = page[page.length - 1];

    const out: NotificationCard = {
        like: [],
        star: [],
        message: [],
        cook: [],
        trend: [],
        recommendation: [],
        missed_message: [],
        content_removed: [],
        comment: [],
        reply: [],
        comment_like: [],
        cooking_reminder,
        streak_reminder,
        leaderboard,
    };

    for (const { type, item } of page) {
        const { cursor_ts: _omit, ...rest } = item; 
        (out[type] as unknown[]).push(rest);
    }

    return {
        notifications: out,
        nextCursor: hasMore && last ? last.item.cursor_ts : null,
        hasMore,
        ...(unread_count !== undefined ? { unread_count } : {}),
    };
};
