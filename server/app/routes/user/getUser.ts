import db from "@/services/db";
import { User, Avatar } from "@/types/user.types";
import { generateAccessToken, generateRefreshToken } from "../../middleware/tokens/token";
import { UltraMinimumProfile, UserPage, UserPagination } from "@/types/profile.types";

const getUser = async (sub: string): Promise<{ user: User; accessToken: string; refreshToken: string; } | null> => {
    const result = await db.query(
        `SELECT
            sub,
            email,
            first_name,
            last_name,
            dob,
            profile_name,
            bio,
            website,
            profile_img_url,
            avatar,
            tag_color,
            status,
            bread,
            xp,
            level,
            badge,
            favorite_food
        FROM users
        WHERE sub = $1 AND status = 'active'
        `,
        [sub]
    );

    if (!result.rowCount) return null;

    const row = result.rows[0];

    const tokenPayload = {
        sub: row.sub,
        email: row.email,
    };

    const payload: User = {
        sub: row.sub,
        email: row.email,
        firstName: row.first_name || undefined,
        lastName: row.last_name || undefined,
        dob: row.dob,
        profile_name: row.profile_name,
        bio: row.bio,
        website: row.website,
        profile_img_url: row.profile_img_url,
        avatar: row.avatar ?? undefined,
        tag_color: row.tag_color ?? null,
        bread: row.bread ?? 0,
        xp: row.xp ?? 0,
        level: row.level ?? 1,
        badge: row.badge ?? 1,
        favorite_food: row.favorite_food ?? null
    };

    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);

    return { user: payload, accessToken, refreshToken };
};

export const getUsers = async (
    pagination: UserPagination = {
        cursor: null,
        limit: 30,
    }
): Promise<UserPage> => {
    const { cursor, limit } = pagination;

    // Enforce a reasonable server-side page size.
    const pageSize = Math.min(
        Math.max(Math.floor(limit) || 30, 1),
        100,
    );

    const result = await db.query(
        `SELECT
            sub,
            first_name,
            last_name,
            profile_name,
            profile_img_url,
            avatar,
            xp,
            badge
         FROM users
         WHERE status = 'active'
           AND ($1::text IS NULL OR sub > $1::text)
         ORDER BY sub ASC
         LIMIT $2`,
        [
            cursor?.sub ?? null,
            pageSize + 1,
        ],
    );

    // The extra row tells us whether another page exists.
    const hasMore = result.rows.length > pageSize;
    const pageRows = result.rows.slice(0, pageSize);

    const users: UltraMinimumProfile[] = pageRows.map((row: any) => ({
        sub: row.sub,
        badge: row.badge ?? 1,
        avatar: row.avatar ?? undefined,
        xp: row.xp ?? 0,
        profile_name: row.profile_name,
        firstName: row.first_name || undefined,
        lastName: row.last_name || undefined,
        profile_img_url: row.profile_img_url ?? null,
    }));

    const last = users[users.length - 1];

    return {
        users,
        hasMore,
        nextCursor: hasMore && last ? { sub: last.sub } : null,
    };
};

export default getUser;