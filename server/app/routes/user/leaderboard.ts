import db from "@/services/db";
import { LeaderboardEntry } from "@/types/profile.types";

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

/**
 * Single source of truth for leaderboard order. Used by the list, the single-user
 * rank lookup, and the leaderboard push job, so they can never disagree.
 *
 * level / xp / bread are nullable columns and Postgres sorts NULLs FIRST on DESC,
 * so a stray NULL would otherwise rank above everyone. COALESCE keeps them at the bottom.
 * (A NULL last_action_at sorts last on ASC, i.e. loses ties, which is what we want.)
 */
export const LEADERBOARD_ORDER = `
    COALESCE(level, 1) DESC,
    COALESCE(xp, 0) DESC,
    COALESCE(bread, 0) DESC,
    last_action_at ASC,
    sub ASC
`;

export const get_leaderboard_rankings = async (
    limit: number = DEFAULT_PAGE_SIZE,
    cursor: number = 0
): Promise<{ rankings: LeaderboardEntry[]; hasMore: boolean } | null> => {
    // limit/cursor come straight from the socket payload: clamp them so a client
    // can't ask for a million rows or a negative offset.
    const pageSize = Math.min(Math.max(Math.trunc(Number(limit)) || DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const offset = Math.max(Math.trunc(Number(cursor)) || 0, 0);

    try {
        const result = await db.query(
            `
            SELECT
                ROW_NUMBER() OVER (ORDER BY ${LEADERBOARD_ORDER})::int AS rank,
                sub, avatar, first_name, last_name, profile_name,
                COALESCE(xp, 0) AS xp,
                COALESCE(level, 1) AS level,
                badge,
                COALESCE(bread, 0) AS bread,
                tag_color
            FROM users
            WHERE status = 'active'
            ORDER BY ${LEADERBOARD_ORDER}
            LIMIT $1 OFFSET $2
            `,
            [pageSize + 1, offset]
        );

        if (!result.rows.length) return { rankings: [], hasMore: false };

        const hasMore = result.rows.length > pageSize;
        return { rankings: result.rows.slice(0, pageSize), hasMore };
    } catch (err: any) {
        console.error("Leaderboard error", err.detail ?? err.message);
        return null;
    }
};

export const get_user_global_rank = async (
    user_sub: string
): Promise<number | null> => {
    try {
        const result = await db.query(
            `
            SELECT rank FROM (
                SELECT
                    sub,
                    ROW_NUMBER() OVER (ORDER BY ${LEADERBOARD_ORDER})::int AS rank
                FROM users
                WHERE status = 'active'
            ) ranked
            WHERE sub = $1
            `,
            [user_sub]
        );

        if (!result.rows.length) return null;

        return result.rows[0].rank;
    } catch (err: any) {
        console.error("Global rank error", err.detail ?? err.message);
        return null;
    }
};