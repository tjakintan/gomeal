import db from "@/services/db";
import {
    Comment,
    COMMENT_ERRORS,
    COMMENT_MAX_LENGTH,
    CommentError,
    CommentLikePage,
    CommentPage,
    CommentPagination,
    CreateCommentParams,
    CreatedComment,
    PostCommentPage,
    RemovedComment,
} from "@/types/comment.types";
import { APPROVED_POST_FILTER, requestModeration } from "../internal/moderation";
import { BLOCKED_USER_FILTER, blockedFilter } from "../user/block";

/* -------------------------------------------------------------------------- */
/* HELPERS                                                                     */
/* -------------------------------------------------------------------------- */

const fail = (error: CommentError): never => {
    throw new Error(error);
};

/** The error to send to the app: ours as it is, anything else as the fallback. */
export const comment_error = (err: unknown, fallback: string): string =>
    err instanceof Error && (COMMENT_ERRORS as readonly string[]).includes(err.message)
        ? err.message
        : fallback;

// $1 is always the user who is asking.
const COMMENT_COLUMNS = `
    c.id,
    c.post_id,
    c.parent_comment_id,
    c.content,
    c.created_at,
    u.sub,
    u.badge,
    u.avatar,
    u.xp,
    u.profile_name,
    u.first_name,
    u.last_name,
    u.profile_img_url,
    (c.user_sub = $1) AS is_mine,
    (c.user_sub = p.user_sub) AS is_author,
    c.is_pinned,
    (p.user_sub = $1 AND c.parent_comment_id IS NULL) AS can_pin,
    (SELECT COUNT(*)::int FROM comment_actions a WHERE a.comment_id = c.id) AS like_count,
    EXISTS (
        SELECT 1 FROM comment_actions a WHERE a.comment_id = c.id AND a.user_sub = $1
    ) AS liked,
    (
        SELECT COUNT(*)::int
        FROM comments r
        JOIN users ru ON ru.sub = r.user_sub AND ru.status = 'active'
        WHERE r.parent_comment_id = c.id AND r.deleted_at IS NULL
        ${blockedFilter("$1", "r.user_sub")}
    ) AS reply_count
`;

const VISIBLE_COMMENTS = `
    FROM comments c
    JOIN post p ON p.id = c.post_id
    JOIN users u ON u.sub = c.user_sub AND u.status = 'active'
    WHERE c.deleted_at IS NULL
    ${blockedFilter("$1", "c.user_sub")}
`;

const toComment = (row: any): Comment => ({
    comment_id: Number(row.id),
    post_id: row.post_id,
    parent_comment_id: row.parent_comment_id === null ? null : Number(row.parent_comment_id),
    content: row.content,
    created_at: row.created_at,
    user: {
        sub: row.sub,
        badge: row.badge,
        avatar: row.avatar,
        xp: row.xp,
        profile_name: row.profile_name,
        firstName: row.first_name,
        lastName: row.last_name,
        profile_img_url: row.profile_img_url,
    },
    like_count: row.like_count,
    reply_count: row.reply_count,
    liked: row.liked,
    is_mine: row.is_mine,
    is_author: row.is_author,
    is_pinned: row.is_pinned,
    can_pin: row.can_pin,
});

/** Expects limit + 1 rows, the extra one says whether there is another page. */
const toPage = (rows: any[], limit: number): CommentPage => {
    const comments = rows.slice(0, limit).map(toComment);
    const hasMore = rows.length > limit;

    return {
        comments,
        nextCursor: hasMore ? comments[comments.length - 1].comment_id : null,
        hasMore,
    };
};

/** The owner of a post this user may see. Same rules as opening the post. */
const get_visible_post_owner = async (post_id: number, user_sub: string): Promise<string> => {
    const result = await db.query(
        `SELECT p.user_sub
         FROM post p
         WHERE p.id = $1
           AND p.status = 'active'
           ${BLOCKED_USER_FILTER}
           AND (p.user_sub = $2 OR (TRUE ${APPROVED_POST_FILTER}))`,
        [post_id, user_sub]
    );

    return result.rows[0]?.user_sub ?? fail("post_not_found");
};

const get_visible_comment = async (comment_id: number, user_sub: string): Promise<Comment> => {
    const result = await db.query(
        `SELECT ${COMMENT_COLUMNS} ${VISIBLE_COMMENTS} AND c.id = $2`,
        [user_sub, comment_id]
    );

    return result.rows[0] ? toComment(result.rows[0]) : fail("comment_not_found");
};

/* -------------------------------------------------------------------------- */
/* READ                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Everyone's comments and replies on each post, the same numbers for every user.
 * Replies in a thread that isn't shown don't count.
 */
export const get_comment_counts = async (post_ids: number[]): Promise<Map<number, number>> => {
    if (!post_ids.length) return new Map();

    const result = await db.query(
        `SELECT c.post_id, COUNT(*)::int AS count
         FROM comments c
         JOIN users u ON u.sub = c.user_sub AND u.status = 'active'
         LEFT JOIN comments t ON t.id = c.parent_comment_id
         LEFT JOIN users tu ON tu.sub = t.user_sub
         WHERE c.post_id = ANY($1::int[])
           AND c.deleted_at IS NULL
           AND (t.id IS NULL OR (t.deleted_at IS NULL AND tu.status = 'active'))
         GROUP BY c.post_id`,
        [post_ids]
    );

    return new Map(result.rows.map((row: any) => [Number(row.post_id), row.count]));
};

export const get_comment_count = async (post_id: number): Promise<number> =>
    (await get_comment_counts([post_id])).get(Number(post_id)) ?? 0;

// Shown above the others, all of them on the first page
const ON_TOP = `(c.is_pinned OR c.user_sub = p.user_sub)`;

/**
 * Comments on a post, without the replies: what its author pinned, then what its author
 * wrote, then the others. Each of them newest first. The cursor and limit are for the others.
 */
export const get_post_comments = async (
    post_id: number,
    user_sub: string,
    { cursor, limit }: CommentPagination
): Promise<PostCommentPage> => {
    await get_visible_post_owner(post_id, user_sub);

    const [top, result, comment_count] = await Promise.all([
        cursor !== null ? { rows: [] } : db.query(
            `SELECT ${COMMENT_COLUMNS} ${VISIBLE_COMMENTS}
               AND c.post_id = $2
               AND c.parent_comment_id IS NULL
               AND ${ON_TOP}
             ORDER BY c.is_pinned DESC, c.id DESC`,
            [user_sub, post_id]
        ),
        db.query(
            `SELECT ${COMMENT_COLUMNS} ${VISIBLE_COMMENTS}
               AND c.post_id = $2
               AND c.parent_comment_id IS NULL
               AND NOT ${ON_TOP}
               AND ($3::bigint IS NULL OR c.id < $3::bigint)
             ORDER BY c.id DESC
             LIMIT $4`,
            [user_sub, post_id, cursor, limit + 1]
        ),
        get_comment_count(post_id),
    ]);

    const page = toPage(result.rows, limit);
    return { ...page, comments: [...top.rows.map(toComment), ...page.comments], comment_count };
};

/** Replies to a comment, oldest first so that they read as a conversation. */
export const get_comment_replies = async (
    comment_id: number,
    user_sub: string,
    { cursor, limit }: CommentPagination
): Promise<CommentPage> => {
    const parent = await get_visible_comment(comment_id, user_sub);
    await get_visible_post_owner(parent.post_id, user_sub);

    const result = await db.query(
        `SELECT ${COMMENT_COLUMNS} ${VISIBLE_COMMENTS}
           AND c.parent_comment_id = $2
           AND ($3::bigint IS NULL OR c.id > $3::bigint)
         ORDER BY c.id
         LIMIT $4`,
        [user_sub, comment_id, cursor, limit + 1]
    );

    return toPage(result.rows, limit);
};

/** Who liked a comment, newest first. */
export const get_comment_likes = async (
    comment_id: number,
    user_sub: string,
    { cursor, limit }: CommentPagination
): Promise<CommentLikePage> => {
    const comment = await get_visible_comment(comment_id, user_sub);
    await get_visible_post_owner(comment.post_id, user_sub);

    const result = await db.query(
        `SELECT
            a.id AS like_id,
            u.sub, u.badge, u.avatar, u.xp, u.level, u.profile_name,
            u.first_name, u.last_name, u.profile_img_url, u.tag_color, u.favorite_food
         FROM comment_actions a
         JOIN users u ON u.sub = a.user_sub AND u.status = 'active'
         WHERE a.comment_id = $2
           AND a.action_type = 'like'
           AND ($3::bigint IS NULL OR a.id < $3::bigint)
           ${blockedFilter("$1", "a.user_sub")}
         ORDER BY a.id DESC
         LIMIT $4`,
        [user_sub, comment_id, cursor, limit + 1]
    );

    const rows = result.rows.slice(0, limit);
    const hasMore = result.rows.length > limit;

    return {
        users: rows.map((row: any) => ({
            sub: row.sub,
            badge: row.badge,
            avatar: row.avatar,
            xp: row.xp,
            level: row.level,
            profile_name: row.profile_name,
            firstName: row.first_name,
            lastName: row.last_name,
            profile_img_url: row.profile_img_url,
            tag_color: row.tag_color,
            favorite_food: row.favorite_food,
        })),
        nextCursor: hasMore ? Number(rows[rows.length - 1].like_id) : null,
        hasMore,
    };
};

/* -------------------------------------------------------------------------- */
/* WRITE                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Adds a comment or a reply and queues it for moderation. It shows right away,
 * like a bio, and is removed if the worker rejects it (see handleRejection).
 *
 * Threads are one level deep: answering a reply adds to the same thread, but
 * the author of that reply is the one who gets notified.
 */
export const create_comment = async ({
    post_id,
    user_sub,
    content,
    parent_comment_id = null,
}: CreateCommentParams): Promise<CreatedComment> => {
    const text = content.trim();
    if (!text) fail("comment_empty");
    if (text.length > COMMENT_MAX_LENGTH) fail("comment_too_long");

    const owner_sub = await get_visible_post_owner(post_id, user_sub);

    const answered = parent_comment_id === null
        ? null
        : await get_visible_comment(parent_comment_id, user_sub);
    if (answered && answered.post_id !== post_id) fail("comment_not_found");

    // Checked and locked again as part of the insert, in case the thread was just removed.
    const thread_id = answered ? answered.parent_comment_id ?? answered.comment_id : null;
    const inserted = await db.query(
        `WITH thread AS (
            SELECT id FROM comments
            WHERE id = $3::bigint AND deleted_at IS NULL
            FOR SHARE
         )
         INSERT INTO comments (post_id, user_sub, parent_comment_id, content)
         SELECT $1::int, $2::varchar, $3::bigint, $4::text
         WHERE $3::bigint IS NULL OR EXISTS (SELECT 1 FROM thread)
         RETURNING id`,
        [post_id, user_sub, thread_id, text]
    );
    if (!inserted.rows[0]) fail("comment_not_found");

    const comment_id = Number(inserted.rows[0].id);

    // Never throws, and the user doesn't have to wait for the queue.
    void requestModeration({
        type: "comment",
        commentId: comment_id,
        userSub: user_sub,
        snapshot: { comment: text },
    });

    return {
        comment: await get_visible_comment(comment_id, user_sub),
        receiver_sub: answered ? answered.user.sub : owner_sub,
        action_type: answered ? "reply" : "comment",
    };
};

/**
 * Hides a comment, its replies and their notifications. With user_sub, only if
 * that user wrote it. Returns null if there was nothing to remove.
 */
export const remove_comment = async (
    comment_id: number,
    user_sub: string | null = null
): Promise<RemovedComment | null> => {
    const result = await db.query(
        `WITH target AS (
            UPDATE comments
            SET deleted_at = NOW(), updated_at = NOW()
            WHERE id = $1
              AND deleted_at IS NULL
              AND ($2::varchar IS NULL OR user_sub = $2::varchar)
            RETURNING id, post_id
         ),
         replies AS (
            UPDATE comments c
            SET deleted_at = NOW(), updated_at = NOW()
            FROM target t
            WHERE c.parent_comment_id = t.id AND c.deleted_at IS NULL
            RETURNING c.id
         ),
         hidden AS (
            UPDATE notifications n
            SET status = 'pending_delete', status_created_on = NOW()
            WHERE n.status = 'active'
              AND COALESCE(n.comment_id, n.liked_comment_id) IN (SELECT id FROM target UNION ALL SELECT id FROM replies)
         )
         SELECT id, post_id FROM target`,
        [comment_id, user_sub]
    );

    const row = result.rows[0];
    return row ? { comment_id: Number(row.id), post_id: row.post_id } : null;
};

/** Sets, rather than toggles, the like: sending it twice changes nothing. added says if it is a new one. */
export const set_comment_like = async (
    comment_id: number,
    user_sub: string,
    liked: boolean
): Promise<{ comment: Comment; added: boolean }> => {
    const comment = await get_visible_comment(comment_id, user_sub);
    await get_visible_post_owner(comment.post_id, user_sub);

    const result = await db.query(
        liked
            ? `INSERT INTO comment_actions (comment_id, user_sub, action_type)
               VALUES ($1, $2, 'like')
               ON CONFLICT (comment_id, user_sub, action_type) DO NOTHING`
            : `DELETE FROM comment_actions
               WHERE comment_id = $1 AND user_sub = $2 AND action_type = 'like'`,
        [comment_id, user_sub]
    );

    return {
        comment: await get_visible_comment(comment_id, user_sub),
        added: liked && (result.rowCount ?? 0) > 0,
    };
};

/** Only the author of the post can pin, and only comments on the post itself. */
export const set_comment_pin = async (
    comment_id: number,
    user_sub: string,
    pinned: boolean
): Promise<Comment> => {
    const comment = await get_visible_comment(comment_id, user_sub);
    if (!comment.can_pin) fail("comment_not_found");

    await db.query(
        `UPDATE comments
         SET is_pinned = $2::boolean
         WHERE id = $1 AND deleted_at IS NULL`,
        [comment_id, pinned]
    );

    return get_visible_comment(comment_id, user_sub);
};
