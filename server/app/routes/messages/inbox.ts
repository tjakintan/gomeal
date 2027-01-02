import db from "@/services/db";
import { InboxConversation } from "@/types/messages.types";
import { muted_now } from "./group";


/**
 * Fetches the current user's direct-message inbox.
 *
 * Returns one row per active direct conversation the user participates in,
 * each paired with the other participant's minimal profile, the most recent
 * active message in that conversation (if any), and the count of unread
 * messages sent by the other user.
 *
 * Conversations are excluded if:
 * - They are not type `'direct'`.
 * - The other participant's account is not `'active'`.
 * - Either user has blocked the other (in either direction).
 *
 * The other participant is included even if their own participant status is
 * `'left'` or `'pending'` — this keeps closed/pending threads visible in the
 * inbox rather than silently dropping them, while `me.status = 'accepted'`
 * ensures only conversations the *current* user hasn't left are returned.
 *
 * Results are ordered by most recent message activity, with conversations
 * that have no messages yet falling to the end (`NULLS LAST`) and then
 * ordered by creation date.
 *
 * @param current_user_sub - The `sub` (subject identifier) of the
 * authenticated user whose inbox is being fetched.
 *
 * @returns A list of {@link InboxConversation} objects, one per visible
 * direct conversation, each including the conversation metadata, the other
 * user's profile, the last message (if present), and an unread count.
 *
 * @throws Propagates any error thrown by the underlying `db.query` call
 * (e.g. connection failures) — this function does not catch or wrap
 * database errors itself.
 */
export const get_direct_inbox = async (
    current_user_sub: string
): Promise<InboxConversation[]> => {

    const result = await db.query(
        `
        SELECT
            c.id,
            c.type,
            c.created_at,
            c.created_by,
            ${muted_now("me")} AS is_muted,
            me.muted_until,
            other_cp.nickname,

            u.sub AS other_user_sub,
            u.profile_name,
            u.first_name,
            u.last_name,
            u.profile_img_url,
            u.badge,
            u.avatar,
            u.xp,
            u.level,
            u.bio,
            u.tag_color,
            u.favorite_food,

            lm.id AS last_message_id,
            lm.conversation_id AS last_message_conversation_id,
            lm.sender_sub AS last_message_sender_sub,
            lm.content AS last_message_content,
            lm.message_type AS last_message_type,
            lm.media_group_id AS last_message_media_group_id,
            lm.sent_at AS last_message_sent_at,
            lm.is_read AS last_message_is_read,
            lm.status AS last_message_status,
            lm.status_created_on AS last_message_status_created_on,
            lm.reply_to_id AS last_message_reply_to_id,

            COUNT(unread.id)::int AS unread_count

        FROM conversations c

        JOIN conversation_participants me
            ON me.conversation_id = c.id
           AND me.user_sub = $1
           AND me.status = 'accepted'

        JOIN conversation_participants other_cp
            ON other_cp.conversation_id = c.id
           AND other_cp.user_sub != $1
           AND other_cp.status IN (
               'accepted',
               'left',
               'pending'
           )

        JOIN users u
            ON u.sub = other_cp.user_sub

        LEFT JOIN LATERAL (
            SELECT m.*
            FROM messages m
            WHERE m.conversation_id = c.id
              AND m.status = 'active'
            ORDER BY m.sent_at DESC, m.id DESC
            LIMIT 1
        ) lm ON true

        LEFT JOIN messages unread
            ON unread.conversation_id = c.id
           AND unread.sender_sub != $1
           AND unread.is_read = false
           AND unread.status = 'active'

        WHERE c.type = 'direct'
          AND u.status = 'active'
          AND lm.id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1
              FROM user_blocks ub
              WHERE
                  (
                      ub.blocker_sub = $1
                      AND ub.blocked_sub = u.sub
                  )
                  OR
                  (
                      ub.blocker_sub = u.sub
                      AND ub.blocked_sub = $1
                  )
          )

        GROUP BY
            c.id,
            c.type,
            c.created_at,
            c.created_by,
            me.is_muted,
            me.muted_until,
            other_cp.nickname,
            u.sub,
            u.profile_name,
            u.first_name,
            u.last_name,
            u.profile_img_url,
            u.badge,
            u.avatar,
            u.xp,
            u.level,
            u.bio,
            u.tag_color,
            u.favorite_food,
            lm.id,
            lm.conversation_id,
            lm.sender_sub,
            lm.content,
            lm.message_type,
            lm.media_group_id,
            lm.sent_at,
            lm.is_read,
            lm.status,
            lm.status_created_on,
            lm.reply_to_id

        ORDER BY
            lm.sent_at DESC NULLS LAST,
            c.created_at DESC
        `,
        [
            current_user_sub,
        ]
    );

    return result.rows.map(
        (row: any): InboxConversation => ({
            conversation: {
                id: row.id,
                type: "direct",
                created_at: row.created_at,
                created_by: row.created_by,
            },

            other_user: {
                sub: row.other_user_sub,
                badge: row.badge,
                avatar: row.avatar,
                profile_name: row.profile_name,
                firstName: row.first_name,
                lastName: row.last_name,
                profile_img_url: row.profile_img_url,
                tag_color: row.tag_color,
                level: row.level,
                xp: row.xp,
                bio: row.bio,
                favorite_food: row.favorite_food,
            },

            last_message:
                row.last_message_id
                    ? {
                        id: row.last_message_id,
                        conversation_id:
                            row.last_message_conversation_id,
                        sender_sub:
                            row.last_message_sender_sub,
                        content:
                            row.last_message_content,
                        message_type:
                            row.last_message_type,
                        media_group_id:
                            row.last_message_media_group_id,
                        sent_at:
                            row.last_message_sent_at,
                        is_read:
                            row.last_message_is_read,
                        status:
                            row.last_message_status,
                        status_created_on:
                            row.last_message_status_created_on,
                        reply_to_id:
                            row.last_message_reply_to_id,
                    }
                    : undefined,

            unread_count:
                Number(
                    row.unread_count ?? 0
                ),

            is_muted: row.is_muted,
            muted_until: row.muted_until,

            nickname: row.nickname,
        })
    );
};


/**
 * The groups someone is in. Shaped like the direct chats, so the app can put them in one list.
 *
 * Unread is counted from last_read_message_id, and what happened in the group
 * ("added Sam") does not count as unread.
 */
export const get_group_inbox = async (
    current_user_sub: string
): Promise<InboxConversation[]> => {

    const result = await db.query(
        `
        SELECT
            c.id, c.created_at, c.created_by, c.name, c.image_url,
            ${muted_now("me")} AS is_muted,
            me.muted_until,
            to_jsonb(lm) AS last_message,
            lm.sent_at AS last_message_sent_at,
            lm.sender_name,
            unread.count AS unread_count,
            people.count AS member_count,
            people.seen_count,
            people.members

        FROM conversations c

        JOIN conversation_participants me
            ON me.conversation_id = c.id
           AND me.user_sub = $1
           AND me.status = 'accepted'

        JOIN LATERAL (
            SELECT
                m.id, m.conversation_id, m.sender_sub, m.content, m.message_type,
                m.media_group_id, m.sent_at, m.is_read, m.status, m.status_created_on,
                m.reply_to_id,
                COALESCE(cp.nickname, u.profile_name) AS sender_name
            FROM messages m
            LEFT JOIN users u ON u.sub = m.sender_sub AND u.status = 'active'
            LEFT JOIN conversation_participants cp
                ON cp.conversation_id = c.id AND cp.user_sub = m.sender_sub
            WHERE m.conversation_id = c.id
              AND m.status = 'active'
              AND m.sent_at >= me.joined_at
              AND NOT EXISTS (
                  SELECT 1 FROM message_deletions md
                  WHERE md.message_id = m.id AND md.user_sub = $1
              )
            ORDER BY m.id DESC
            LIMIT 1
        ) lm ON true

        CROSS JOIN LATERAL (
            SELECT COUNT(*)::int AS count
            FROM messages m
            WHERE m.conversation_id = c.id
              AND m.status = 'active'
              AND m.id > COALESCE(me.last_read_message_id, 0)
              AND m.sent_at >= me.joined_at
              AND m.sender_sub <> $1
              AND m.message_type <> 'system'
        ) unread

        CROSS JOIN LATERAL (
            SELECT
                COUNT(*)::int AS count,
                COUNT(*) FILTER (
                    WHERE cp.user_sub NOT IN ($1, lm.sender_sub)
                      AND cp.last_read_message_id >= lm.id
                )::int AS seen_count,
                (jsonb_agg(
                    jsonb_build_object(
                        'sub', u.sub,
                        'profile_name', u.profile_name,
                        'firstName', u.first_name,
                        'lastName', u.last_name,
                        'profile_img_url', u.profile_img_url,
                        'badge', u.badge,
                        'avatar', u.avatar,
                        'xp', u.xp
                    )
                    ORDER BY (cp.user_sub = $1), cp.joined_at, cp.id
                ) FILTER (WHERE cp.user_sub <> $1)) AS members
            FROM conversation_participants cp
            JOIN users u ON u.sub = cp.user_sub AND u.status = 'active'
            WHERE cp.conversation_id = c.id AND cp.status <> 'left'
        ) people

        WHERE c.type = 'group'
        ORDER BY lm.sent_at DESC
        `,
        [current_user_sub]
    );

    return result.rows.map((row: any): InboxConversation => {
        // through JSON the date lost its time zone, so take the one pg made
        const { sender_name, ...last_message } = row.last_message;

        return {
            conversation: {
                id: row.id,
                type: "group",
                created_at: row.created_at,
                created_by: row.created_by,
                name: row.name,
                image_url: row.image_url,
            },
            other_user: null,
            last_message: { ...last_message, sent_at: row.last_message_sent_at },
            unread_count: row.unread_count,
            is_muted: row.is_muted,
            muted_until: row.muted_until,
            group: {
                members: (row.members ?? []).slice(0, 3),
                member_count: row.member_count,
                last_sender_name: row.sender_name,
                seen_count: row.seen_count,
            },
        };
    });
};
