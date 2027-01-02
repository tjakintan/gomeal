import db from "@/services/db";
import { PoolClient } from "pg";
import {
    ChatMember,
    ConversationDetails,
    ConversationMediaKind,
    ConversationType,
    DirectConversation,
    GroupConversation,
    Message,
} from "@/types/messages.types";
import { can_message_user, filter_addable_users } from "../user/message_settings";
import { is_user_blocked } from "../user/block";

/** Everyone in the group, yourself included. */
export const MAX_GROUP_MEMBERS = 50;
/** Without yourself: with one it is a direct chat. */
export const MIN_GROUP_INVITES = 2;
export const MAX_GROUP_NAME = 80;
export const MAX_NICKNAME = 50;

/** Errors the app shows something for. Any other error stays on the server. */
export const KNOWN_ERRORS = new Set([
    "message_not_allowed",
    "user_blocked",
    "conversation_not_found",
    "not_group_admin",
    "group_full",
    "group_too_small",
    "group_user_not_allowed",
]);

/** How long a chat can be muted for, in hours. Without one it stays muted until they change it. */
export const MUTE_HOURS = [1, 8, 24];

/** SQL: whether this participant has the chat muted now. A timed mute ends by itself. */
export const muted_now = (participant: string) =>
    `(${participant}.is_muted AND (${participant}.muted_until IS NULL OR ${participant}.muted_until > NOW()))`;

export type ConversationAccess = {
    type: ConversationType;
    role: "admin" | "member";
    status: "accepted" | "pending" | "left";
    joined_at: Date;
    is_muted: boolean;
    muted_until: Date | null;
    name: string | null;
};

/**
 * What `user_sub` may do in a chat, or null when they are not in it (any more).
 * This is the authorization check for everything about groups.
 */
export const get_conversation_access = async (
    conversation_id: number,
    user_sub: string,
    client?: PoolClient,
): Promise<ConversationAccess | null> => {
    const result = await (client ?? db).query(
        `SELECT c.type, c.name, cp.role, cp.status, cp.joined_at,
                ${muted_now("cp")} AS is_muted, cp.muted_until
         FROM conversation_participants cp
         JOIN conversations c ON c.id = cp.conversation_id
         WHERE cp.conversation_id = $1 AND cp.user_sub = $2 AND cp.status <> 'left'`,
        [conversation_id, user_sub],
    );
    return result.rows[0] ?? null;
};

const require_access = async (
    conversation_id: number,
    user_sub: string,
    client?: PoolClient,
): Promise<ConversationAccess> => {
    const access = await get_conversation_access(conversation_id, user_sub, client);
    if (!access) throw new Error("conversation_not_found");
    return access;
};

const require_group = async (
    conversation_id: number,
    user_sub: string,
    client?: PoolClient,
): Promise<ConversationAccess> => {
    const access = await require_access(conversation_id, user_sub, client);
    if (access.type !== "group") throw new Error("conversation_not_found");
    return access;
};

/** Everyone else in the chat. Empty when `user_sub` is not in it. */
export const get_other_member_subs = async (
    conversation_id: number,
    user_sub: string,
): Promise<string[]> => {
    const result = await db.query(
        `SELECT cp.user_sub
         FROM conversation_participants cp
         WHERE cp.conversation_id = $1
           AND cp.user_sub <> $2
           AND cp.status <> 'left'
           AND EXISTS (
               SELECT 1 FROM conversation_participants me
               WHERE me.conversation_id = $1 AND me.user_sub = $2 AND me.status <> 'left'
           )`,
        [conversation_id, user_sub],
    );
    return result.rows.map((row: any) => row.user_sub);
};

/** With the people who left, so their old messages keep a name. */
export const get_conversation_members = async (
    conversation_id: number,
): Promise<ChatMember[]> => {
    const result = await db.query(
        `SELECT u.sub, u.status AS user_status, u.profile_name, u.first_name, u.last_name,
                u.profile_img_url, u.badge, u.avatar, u.xp,
                cp.role, cp.status, cp.nickname, cp.last_read_message_id
         FROM conversation_participants cp
         JOIN users u ON u.sub = cp.user_sub
         WHERE cp.conversation_id = $1
         ORDER BY (cp.role = 'admin') DESC, cp.joined_at ASC, cp.id ASC`,
        [conversation_id],
    );

    return result.rows.map((row: any): ChatMember => {
        const active = row.user_status === "active";
        return {
            sub: row.sub,
            profile_name: active ? row.profile_name : "GoMeal user",
            firstName: active ? row.first_name ?? undefined : undefined,
            lastName: active ? row.last_name ?? undefined : undefined,
            profile_img_url: active ? row.profile_img_url : null,
            badge: row.badge,
            avatar: row.avatar,
            xp: row.xp,
            role: row.role ?? "member",
            status: active ? row.status : "left",
            nickname: active ? row.nickname : null,
            last_read_message_id: row.last_read_message_id,
        };
    });
};

/** The name of a group, or who is in it when it has none. */
export const get_group_title = async (
    conversation_id: number,
    for_sub: string,
): Promise<string> => {
    const result = await db.query(
        `SELECT c.name, (
            SELECT string_agg(x.profile_name, ', ')
            FROM (
                SELECT u.profile_name
                FROM conversation_participants cp
                JOIN users u ON u.sub = cp.user_sub AND u.status = 'active'
                WHERE cp.conversation_id = c.id AND cp.status <> 'left' AND cp.user_sub <> $2
                ORDER BY cp.joined_at ASC, cp.id ASC
                LIMIT 3
            ) x
         ) AS people
         FROM conversations c
         WHERE c.id = $1`,
        [conversation_id, for_sub],
    );
    return result.rows[0]?.name || result.rows[0]?.people || "Group chat";
};

/** What someone is called in this chat. */
export const get_member_name = async (
    conversation_id: number,
    user_sub: string,
): Promise<string> => {
    const result = await db.query(
        `SELECT COALESCE(cp.nickname, u.profile_name) AS name
         FROM users u
         LEFT JOIN conversation_participants cp
           ON cp.user_sub = u.sub AND cp.conversation_id = $1
         WHERE u.sub = $2`,
        [conversation_id, user_sub],
    );
    return result.rows[0]?.name ?? "Someone";
};

const get_conversation_row = async (
    conversation_id: number,
): Promise<DirectConversation | GroupConversation> => {
    const result = await db.query(
        `SELECT id, type, created_at, created_by, name, image_url FROM conversations WHERE id = $1`,
        [conversation_id],
    );
    return result.rows[0];
};

/** What the chat and its profile show about it, apart from the messages. */
export const get_conversation_details = async (
    conversation_id: number,
    user_sub: string,
): Promise<ConversationDetails> => {
    const access = await require_access(conversation_id, user_sub);

    const [conversation, members] = await Promise.all([
        get_conversation_row(conversation_id),
        get_conversation_members(conversation_id),
    ]);

    const other = members.find((member) => member.sub !== user_sub);

    return {
        conversation,
        members,
        is_muted: access.is_muted,
        muted_until: access.muted_until,
        can_message:
            access.type === "group" || !other || await can_message_user(user_sub, other.sub),
    };
};

/**
 * "added Sam": the name of who did it is in front of it in the app.
 * Group messages have is_read = true from the start, because that column has room for one reader.
 * Who has seen what is in conversation_participants.last_read_message_id.
 */
const insert_system_message = async (
    client: PoolClient,
    conversation_id: number,
    actor_sub: string,
    content: string,
): Promise<Message> => {
    const result = await client.query(
        `INSERT INTO messages (conversation_id, sender_sub, content, message_type, is_read)
         VALUES ($1, $2, $3, 'system', true)
         RETURNING *`,
        [conversation_id, actor_sub, content],
    );
    const message = result.rows[0];

    await client.query(
        `UPDATE conversation_participants SET last_read_message_id = $3
         WHERE conversation_id = $1 AND user_sub = $2`,
        [conversation_id, actor_sub, message.id],
    );
    return message;
};

const transaction = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client: PoolClient = await db.connect();
    try {
        await client.query("BEGIN");
        const result = await run(client);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
};

/** One change at a time per group, so two people adding others can't go over the limit. */
const lock_group = (client: PoolClient, conversation_id: number) =>
    client.query(`SELECT id FROM conversations WHERE id = $1 FOR UPDATE`, [conversation_id]);

const require_addable = async (
    actor_sub: string,
    subs: string[],
    client: PoolClient,
): Promise<void> => {
    const allowed = await filter_addable_users(actor_sub, subs, client);
    if (allowed.length !== subs.length) throw new Error("group_user_not_allowed");
};

const insert_members = async (
    client: PoolClient,
    conversation_id: number,
    actor_sub: string,
    subs: string[],
): Promise<void> => {
    // Someone who comes back starts over: they see what is sent from now on, as a new member does
    await client.query(
        `INSERT INTO conversation_participants
            (conversation_id, user_sub, role, status, added_by, last_read_message_id)
         SELECT $1, sub, 'member', 'accepted', $2,
                (SELECT MAX(id) FROM messages WHERE conversation_id = $1)
         FROM unnest($3::text[]) AS sub
         ON CONFLICT (conversation_id, user_sub) DO UPDATE SET
            role = 'member',
            status = 'accepted',
            added_by = EXCLUDED.added_by,
            last_read_message_id = EXCLUDED.last_read_message_id,
            joined_at = NOW(),
            is_muted = false,
            muted_until = NULL,
            missed_push_stage = 0
         WHERE conversation_participants.status = 'left'`,
        [conversation_id, actor_sub, subs],
    );
};

const names_of = async (client: PoolClient, subs: string[]): Promise<string> => {
    const result = await client.query(
        `SELECT profile_name FROM users WHERE sub = ANY($1::text[]) ORDER BY profile_name ASC`,
        [subs],
    );
    const names = result.rows.map((row: any) => row.profile_name);
    if (names.length > 3) return `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;
    if (names.length > 1) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    return names[0] ?? "someone";
};

export const create_group = async (
    creator_sub: string,
    member_subs: string[],
    name: string | null,
    image_url: string | null,
): Promise<{ conversation_id: number; message: Message; member_subs: string[] }> => {
    const subs = [...new Set(member_subs)].filter((sub) => sub !== creator_sub);
    if (subs.length < MIN_GROUP_INVITES) throw new Error("group_too_small");
    if (subs.length + 1 > MAX_GROUP_MEMBERS) throw new Error("group_full");

    return transaction(async (client) => {
        await require_addable(creator_sub, subs, client);

        const created = await client.query(
            `INSERT INTO conversations (type, created_by, name, image_url, capacity)
             VALUES ('group', $1, $2, $3, $4)
             RETURNING id`,
            [creator_sub, name, image_url, MAX_GROUP_MEMBERS],
        );
        const conversation_id: number = created.rows[0].id;

        await client.query(
            `INSERT INTO conversation_participants (conversation_id, user_sub, role, status)
             VALUES ($1, $2, 'admin', 'accepted')`,
            [conversation_id, creator_sub],
        );
        await insert_members(client, conversation_id, creator_sub, subs);

        const message = await insert_system_message(
            client, conversation_id, creator_sub, "created the group",
        );
        return { conversation_id, message, member_subs: subs };
    });
};

/** Anyone in the group can add people. */
export const add_group_members = async (
    conversation_id: number,
    actor_sub: string,
    member_subs: string[],
): Promise<{ message: Message | null; added: string[] }> =>
    transaction(async (client) => {
        await lock_group(client, conversation_id);
        await require_group(conversation_id, actor_sub, client);

        const current = await client.query(
            `SELECT user_sub FROM conversation_participants
             WHERE conversation_id = $1 AND status <> 'left'`,
            [conversation_id],
        );
        const inside = new Set<string>(current.rows.map((row: any) => row.user_sub));
        const added = [...new Set(member_subs)].filter((sub) => !inside.has(sub));

        if (added.length === 0) return { message: null, added };
        if (inside.size + added.length > MAX_GROUP_MEMBERS) throw new Error("group_full");

        await require_addable(actor_sub, added, client);
        await insert_members(client, conversation_id, actor_sub, added);

        const message = await insert_system_message(
            client, conversation_id, actor_sub, `added ${await names_of(client, added)}`,
        );
        return { message, added };
    });

/** Their cards about this group go with them. */
const mark_left = async (
    client: PoolClient,
    conversation_id: number,
    user_sub: string,
): Promise<boolean> => {
    const result = await client.query(
        `UPDATE conversation_participants SET status = 'left', role = 'member'
         WHERE conversation_id = $1 AND user_sub = $2 AND status <> 'left'`,
        [conversation_id, user_sub],
    );
    await client.query(
        `UPDATE notifications SET status = 'deleted', is_read = true
         WHERE receiver_sub = $1 AND conversation_id = $2 AND status = 'active'`,
        [user_sub, conversation_id],
    );
    return (result.rowCount ?? 0) > 0;
};

export const remove_group_member = async (
    conversation_id: number,
    actor_sub: string,
    target_sub: string,
): Promise<Message> =>
    transaction(async (client) => {
        await lock_group(client, conversation_id);
        const access = await require_group(conversation_id, actor_sub, client);
        if (access.role !== "admin" || actor_sub === target_sub) throw new Error("not_group_admin");

        if (!await mark_left(client, conversation_id, target_sub)) {
            throw new Error("conversation_not_found");
        }
        return insert_system_message(
            client, conversation_id, actor_sub, `removed ${await names_of(client, [target_sub])}`,
        );
    });

export const leave_group = async (
    conversation_id: number,
    user_sub: string,
): Promise<Message> =>
    transaction(async (client) => {
        await lock_group(client, conversation_id);
        await require_group(conversation_id, user_sub, client);

        const message = await insert_system_message(
            client, conversation_id, user_sub, "left the group",
        );
        await mark_left(client, conversation_id, user_sub);

        // A group always has an admin: whoever has been in it the longest
        await client.query(
            `UPDATE conversation_participants SET role = 'admin'
             WHERE id = (
                 SELECT cp.id FROM conversation_participants cp
                 JOIN users u ON u.sub = cp.user_sub AND u.status = 'active'
                 WHERE cp.conversation_id = $1 AND cp.status <> 'left'
                 ORDER BY cp.joined_at ASC, cp.id ASC
                 LIMIT 1
             )
             AND NOT EXISTS (
                 SELECT 1 FROM conversation_participants cp
                 JOIN users u ON u.sub = cp.user_sub AND u.status = 'active'
                 WHERE cp.conversation_id = $1 AND cp.status <> 'left' AND cp.role = 'admin'
             )`,
            [conversation_id],
        );
        return message;
    });

/** What is not given stays as it is. An empty name takes the name away. */
export const update_group = async (
    conversation_id: number,
    actor_sub: string,
    updates: { name?: string | null; image_url?: string | null },
): Promise<Message | null> =>
    transaction(async (client) => {
        await lock_group(client, conversation_id);
        const access = await require_group(conversation_id, actor_sub, client);

        const named = updates.name !== undefined && updates.name !== access.name;
        const pictured = updates.image_url !== undefined;
        if (!named && !pictured) return null;

        await client.query(
            `UPDATE conversations SET
                name = CASE WHEN $2 THEN $3 ELSE name END,
                image_url = CASE WHEN $4 THEN $5 ELSE image_url END
             WHERE id = $1`,
            [conversation_id, named, updates.name ?? null, pictured, updates.image_url ?? null],
        );

        const content = named
            ? updates.name ? `named the group ${updates.name}` : "removed the group name"
            : "changed the group picture";
        return insert_system_message(client, conversation_id, actor_sub, content);
    });

/** Works in direct chats too. null takes the nickname away. */
export const set_nickname = async (
    conversation_id: number,
    actor_sub: string,
    target_sub: string,
    nickname: string | null,
): Promise<void> => {
    await require_access(conversation_id, actor_sub);
    if (await is_user_blocked(actor_sub, target_sub)) throw new Error("user_blocked");

    const result = await db.query(
        `UPDATE conversation_participants SET nickname = $3
         WHERE conversation_id = $1 AND user_sub = $2 AND status <> 'left'`,
        [conversation_id, target_sub, nickname],
    );
    if (!result.rowCount) throw new Error("conversation_not_found");
};

/** Returns when the mute ends, or null when it has no end. */
export const set_conversation_muted = async (
    conversation_id: number,
    user_sub: string,
    is_muted: boolean,
    hours: number | null,
): Promise<Date | null> => {
    await require_access(conversation_id, user_sub);
    const result = await db.query(
        `UPDATE conversation_participants
         SET is_muted = $3, muted_until = NOW() + make_interval(hours => $4::int)
         WHERE conversation_id = $1 AND user_sub = $2
         RETURNING muted_until`,
        [conversation_id, user_sub, is_muted, is_muted ? hours : null],
    );
    return result.rows[0]?.muted_until ?? null;
};

/** Who of `subs` did not mute this chat. */
export const filter_unmuted = async (
    conversation_id: number,
    subs: string[],
): Promise<string[]> => {
    if (subs.length === 0) return [];
    const result = await db.query(
        `SELECT cp.user_sub FROM conversation_participants cp
         WHERE cp.conversation_id = $1 AND cp.user_sub = ANY($2::text[]) AND NOT ${muted_now("cp")}`,
        [conversation_id, subs],
    );
    return result.rows.map((row: any) => row.user_sub);
};

/** Returns the newest message they have seen now, or null when there was nothing new. */
export const mark_group_read = async (
    conversation_id: number,
    reader_sub: string,
): Promise<number | null> => {
    const result = await db.query(
        `UPDATE conversation_participants cp
         SET last_read_message_id = newest.id, missed_push_stage = 0
         FROM (
             SELECT MAX(id) AS id FROM messages
             WHERE conversation_id = $1 AND status = 'active'
         ) newest
         WHERE cp.conversation_id = $1
           AND cp.user_sub = $2
           AND cp.status <> 'left'
           AND newest.id > COALESCE(cp.last_read_message_id, 0)
         RETURNING cp.last_read_message_id`,
        [conversation_id, reader_sub],
    );
    return result.rows[0]?.last_read_message_id ?? null;
};

/** What `$2` can see in conversation `$1`: not deleted, and in a group only since they joined. */
const VISIBLE_MESSAGE = `
    m.conversation_id = $1
    AND m.status = 'active'
    AND NOT EXISTS (
        SELECT 1 FROM message_deletions md WHERE md.message_id = m.id AND md.user_sub = $2
    )
    AND EXISTS (
        SELECT 1 FROM conversation_participants me
        JOIN conversations c ON c.id = me.conversation_id
        WHERE me.conversation_id = $1 AND me.user_sub = $2 AND me.status <> 'left'
          AND (c.type <> 'group' OR m.sent_at >= me.joined_at)
    )
`;

const MEDIA_TYPES: Record<ConversationMediaKind, string[]> = {
    media: ["image", "video", "gif"],
    links: ["link"],
    files: ["file"],
};

/** The photos, videos and GIFs, the links, or the files of a chat. Newest first. */
export const get_conversation_media = async (
    conversation_id: number,
    user_sub: string,
    kind: ConversationMediaKind,
    before_id: number | null,
    limit = 30,
): Promise<{ messages: Message[]; nextCursor: number | null }> => {
    await require_access(conversation_id, user_sub);

    const result = await db.query(
        `SELECT m.id, m.conversation_id, m.sender_sub, m.content, m.message_type, m.media_group_id,
                m.sent_at, m.status, m.file_name, m.file_size
         FROM messages m
         WHERE ${VISIBLE_MESSAGE}
           AND m.message_type = ANY($3::text[])
           AND ($4::int IS NULL OR m.id < $4)
         ORDER BY m.id DESC
         LIMIT $5`,
        [conversation_id, user_sub, MEDIA_TYPES[kind], before_id, limit + 1],
    );

    const messages = result.rows.slice(0, limit);
    return {
        messages,
        nextCursor: result.rows.length > limit ? messages[messages.length - 1].id : null,
    };
};

/** Search inside one chat, newest first. */
export const search_conversation = async (
    conversation_id: number,
    user_sub: string,
    query: string,
    limit = 50,
): Promise<Message[]> => {
    await require_access(conversation_id, user_sub);

    const result = await db.query(
        `SELECT m.id, m.conversation_id, m.sender_sub, m.content, m.message_type, m.sent_at
         FROM messages m
         WHERE ${VISIBLE_MESSAGE}
           AND m.message_type IN ('text', 'link')
           AND m.content ILIKE $3 ESCAPE '\\'
         ORDER BY m.id DESC
         LIMIT $4`,
        [conversation_id, user_sub, `%${query.replace(/[\\%_]/g, "\\$&")}%`, limit],
    );
    return result.rows;
};
