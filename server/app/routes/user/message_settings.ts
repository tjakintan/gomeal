import db from "@/services/db";
import { PoolClient } from "pg";
import { blockedFilter } from "./block";
import { MinimumProfile, UserCursor } from "@/types/profile.types";
import {
    MessageAccess,
    MessagePermission,
    MessageSettings,
    MessageSettingsUpdate,
} from "@/types/message_settings.types";

/** The most people someone can pick for one setting. */
export const MAX_SELECTED_USERS = 500;

const ACCESS_COLUMN: Record<MessagePermission, string> = {
    message: "message_access",
    group: "group_access",
};

/**
 * SQL for "does `ownerSql` allow `actorSql` to do this". No row means everyone.
 * Both are column names or parameters such as "$1", never user input.
 */
const allowsSql = (permission: MessagePermission, ownerSql: string, actorSql: string) => `
    COALESCE((
        SELECT CASE ms.${ACCESS_COLUMN[permission]}
            WHEN 'everyone' THEN true
            WHEN 'selected' THEN EXISTS (
                SELECT 1 FROM message_setting_users msu
                WHERE msu.user_sub = ms.user_sub
                  AND msu.permission = '${permission}'
                  AND msu.allowed_sub = ${actorSql}::text
            )
            ELSE false
        END
        FROM message_settings ms
        WHERE ms.user_sub = ${ownerSql}
    ), true)
`;

export const get_message_settings = async (
    user_sub: string,
    client?: PoolClient,
): Promise<MessageSettings> => {
    const runner = client ?? db;

    const settings = await runner.query(
        `SELECT message_access, group_access FROM message_settings WHERE user_sub = $1`,
        [user_sub],
    );

    const picked = await runner.query(
        `SELECT msu.permission, u.sub, u.profile_name, u.first_name, u.last_name,
                u.profile_img_url, u.badge, u.avatar, u.xp
         FROM message_setting_users msu
         JOIN users u ON u.sub = msu.allowed_sub AND u.status = 'active'
         WHERE msu.user_sub = $1
         ORDER BY u.profile_name ASC`,
        [user_sub],
    );

    const users = (permission: MessagePermission) =>
        picked.rows
            .filter((row: any) => row.permission === permission)
            .map((row: any) => ({
                sub: row.sub,
                profile_name: row.profile_name,
                firstName: row.first_name ?? undefined,
                lastName: row.last_name ?? undefined,
                profile_img_url: row.profile_img_url,
                badge: row.badge,
                avatar: row.avatar,
                xp: row.xp,
            }));

    return {
        messageAccess: (settings.rows[0]?.message_access ?? "everyone") as MessageAccess,
        groupAccess: (settings.rows[0]?.group_access ?? "everyone") as MessageAccess,
        messageUsers: users("message"),
        groupUsers: users("group"),
    };
};

/** A list that is given replaces the one that was there. */
export const update_message_settings = async (
    user_sub: string,
    updates: MessageSettingsUpdate,
): Promise<MessageSettings> => {
    const client: PoolClient = await db.connect();

    try {
        await client.query("BEGIN");

        await client.query(
            `INSERT INTO message_settings (user_sub, message_access, group_access)
             VALUES ($1, COALESCE($2, 'everyone'), COALESCE($3, 'everyone'))
             ON CONFLICT (user_sub) DO UPDATE SET
                message_access = COALESCE($2, message_settings.message_access),
                group_access = COALESCE($3, message_settings.group_access),
                updated_at = NOW()`,
            [user_sub, updates.messageAccess ?? null, updates.groupAccess ?? null],
        );

        const lists: [MessagePermission, string[] | undefined][] = [
            ["message", updates.messageUsers],
            ["group", updates.groupUsers],
        ];

        for (const [permission, subs] of lists) {
            if (!subs) continue;

            await client.query(
                `DELETE FROM message_setting_users
                 WHERE user_sub = $1 AND permission = $2 AND allowed_sub <> ALL($3::text[])`,
                [user_sub, permission, subs],
            );

            await client.query(
                `INSERT INTO message_setting_users (user_sub, allowed_sub, permission)
                 SELECT $1::text, u.sub, $2::text
                 FROM users u
                 WHERE u.sub = ANY($3::text[]) AND u.sub <> $1::text AND u.status = 'active'
                 ON CONFLICT DO NOTHING`,
                [user_sub, permission, subs],
            );
        }

        const settings = await get_message_settings(user_sub, client);
        await client.query("COMMIT");
        return settings;
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
};

/** Can `actor_sub` message `target_sub`, by the settings of `target_sub`. Blocks are checked apart. */
export const can_message_user = async (
    actor_sub: string,
    target_sub: string,
): Promise<boolean> => {
    const result = await db.query(
        `SELECT ${allowsSql("message", "$2", "$1")} AS allowed`,
        [actor_sub, target_sub],
    );
    return result.rows[0]?.allowed === true;
};

/** Both settings allow it, nobody blocked the other, and the account is active. */
const addableSql = (actorSql: string) => `
    u.status = 'active'
    AND u.sub <> ${actorSql}::text
    ${blockedFilter(actorSql, "u.sub")}
    AND ${allowsSql("message", "u.sub", actorSql)}
    AND ${allowsSql("group", "u.sub", actorSql)}
`;

/** The ones of `subs` that `actor_sub` can add to a group. */
export const filter_addable_users = async (
    actor_sub: string,
    subs: string[],
    client?: PoolClient,
): Promise<string[]> => {
    if (subs.length === 0) return [];

    const result = await (client ?? db).query(
        `SELECT u.sub FROM users u WHERE u.sub = ANY($2::text[]) AND ${addableSql("$1")}`,
        [actor_sub, subs],
    );
    return result.rows.map((row: any) => row.sub);
};

/** For the search of a new group, or of a group to add people to. */
export const get_addable_users = async (
    actor_sub: string,
    opts: {
        query?: string;
        conversation_id?: number | null;
        cursor?: UserCursor | null;
        limit?: number;
    } = {},
): Promise<{ users: MinimumProfile[]; hasMore: boolean; nextCursor: UserCursor | null }> => {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 30), 1), 50);
    const query = (opts.query ?? "").trim().replace(/[\\%_]/g, "\\$&");

    const result = await db.query(
        `SELECT u.sub, u.profile_name, u.first_name, u.last_name, u.profile_img_url, u.badge,
                u.avatar, u.xp, u.level, u.bio, u.tag_color, u.favorite_food
         FROM users u
         WHERE ${addableSql("$1")}
           AND ($2::text = '' OR
                u.profile_name ILIKE '%' || $2 || '%' ESCAPE '\\' OR
                u.first_name ILIKE '%' || $2 || '%' ESCAPE '\\' OR
                u.last_name ILIKE '%' || $2 || '%' ESCAPE '\\')
           AND ($3::int IS NULL OR NOT EXISTS (
                SELECT 1 FROM conversation_participants cp
                WHERE cp.conversation_id = $3 AND cp.user_sub = u.sub AND cp.status <> 'left'
           ))
           AND ($4::text IS NULL OR u.sub > $4::text)
         ORDER BY u.sub ASC
         LIMIT $5`,
        [actor_sub, query, opts.conversation_id ?? null, opts.cursor?.sub ?? null, limit + 1],
    );

    const hasMore = result.rows.length > limit;
    const users: MinimumProfile[] = result.rows.slice(0, limit).map((row: any) => ({
        sub: row.sub,
        profile_name: row.profile_name,
        firstName: row.first_name ?? undefined,
        lastName: row.last_name ?? undefined,
        profile_img_url: row.profile_img_url,
        badge: row.badge,
        avatar: row.avatar,
        xp: row.xp,
        level: row.level,
        bio: row.bio,
        tag_color: row.tag_color,
        favorite_food: row.favorite_food,
    }));

    return {
        users,
        hasMore,
        nextCursor: hasMore ? { sub: users[users.length - 1].sub } : null,
    };
};
