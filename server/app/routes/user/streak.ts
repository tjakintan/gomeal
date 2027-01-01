import db from "@/services/db";
import { PoolClient } from "pg";
import {
    UserStreak,
    UserStreakResponse,
    StreakUpdateResponse,
    StreakRewardGranted,
} from "@/types/streak.types";
import { STREAK_REWARDS } from "@/types/reward.types";
import { apply_reward } from "./reward";

type Runner = PoolClient | typeof db;

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

/**
 * Grants a milestone reward exactly once per user (user_streak_rewards PK).
 * Runs inside the caller's transaction, wrapped in a SAVEPOINT so a reward
 * failure never costs the user the streak day they just earned.
 * Returns null if nothing was granted (already claimed, or reward failed).
 */
const grant_streak_reward = async (
    conn: PoolClient,
    user_sub: string,
    milestone: number,
): Promise<StreakRewardGranted | null> => {
    const reward = STREAK_REWARDS[milestone];
    if (!reward) return null;

    await conn.query("SAVEPOINT streak_reward");
    try {
        const claimed = await conn.query(
            `INSERT INTO user_streak_rewards (user_sub, milestone)
             VALUES ($1, $2)
             ON CONFLICT DO NOTHING
             RETURNING milestone`,
            [user_sub, milestone],
        );

        // Already earned on a previous streak
        if (claimed.rowCount === 0) {
            await conn.query("RELEASE SAVEPOINT streak_reward");
            return null;
        }

        if (reward.xp !== 0 || reward.bread !== 0) {
            const applied = await apply_reward(conn, user_sub, reward);
            if (!applied) {
                // user missing/inactive: undo the claim row too
                await conn.query("ROLLBACK TO SAVEPOINT streak_reward");
                await conn.query("RELEASE SAVEPOINT streak_reward");
                return null;
            }
        }

        await conn.query("RELEASE SAVEPOINT streak_reward");
        return {
            milestone,
            xp: reward.xp,
            bread: reward.bread,
        };
    } catch (err: any) {
        console.error("Streak reward error", err.detail ?? err.message);
        await conn.query("ROLLBACK TO SAVEPOINT streak_reward");
        await conn.query("RELEASE SAVEPOINT streak_reward");
        return null;
    }
};

/**
 * True for a post_credit row (alias `pc`) that may still count: not credited yet,
 * the post still exists, and its newest moderation result isn't a rejection.
 */
const IN_REVIEW = `
    pc.credited_at IS NULL
    AND EXISTS (SELECT 1 FROM post p WHERE p.id = pc.post_id AND p.status = 'active')
    AND (
        SELECT m.status FROM content_moderation m
        WHERE m.content_type = 'recipe' AND m.post_id = pc.post_id
        ORDER BY m.moderation_version DESC
        LIMIT 1
    ) IS DISTINCT FROM 'rejected'
`;

/**
 * SQL condition on user_streaks `s`: every day between the last counted day and
 * yesterday has a post in review, so the streak isn't lost yet.
 * With no missed day this is simply last_activity_date >= yesterday.
 */
export const STREAK_ALIVE = `(
    s.last_activity_date + 1 + (
        SELECT COUNT(DISTINCT pc.uploaded_on)::int
        FROM post_credit pc
        WHERE pc.user_sub = s.user_sub
          AND pc.uploaded_on > s.last_activity_date
          AND pc.uploaded_on < (NOW() AT TIME ZONE s.timezone)::date
          AND ${IN_REVIEW}
    ) >= (NOW() AT TIME ZONE s.timezone)::date
)`;

/** SQL condition on user_streaks `s`: a post uploaded today is still in review. */
export const POSTED_TODAY_IN_REVIEW = `EXISTS (
    SELECT 1 FROM post_credit pc
    WHERE pc.user_sub = s.user_sub
      AND pc.uploaded_on = (NOW() AT TIME ZONE s.timezone)::date
      AND ${IN_REVIEW}
)`;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export const is_valid_timezone = (tz: string): boolean => {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

const empty_streak = (user_sub: string, timezone = "UTC"): UserStreak => {
    const now = new Date().toISOString();
    return {
        user_sub,
        current_streak: 0,
        longest_streak: 0,
        last_activity_date: null,
        total_active_days: 0,
        timezone,
        created_at: now,
        updated_at: now,
    };
};

/* ------------------------------------------------------------------ */
/* INSERT                                                              */
/* ------------------------------------------------------------------ */

/**
 * Creates the user's streak row if it doesn't exist yet. Safe to call repeatedly.
 */
export const ensure_user_streak = async (
    user_sub: string,
    timezone: string = "UTC",
    runner: Runner = db,
): Promise<void> => {
    const tz = is_valid_timezone(timezone) ? timezone : "UTC";
    await runner.query(
        `INSERT INTO user_streaks (user_sub, timezone)
         VALUES ($1, $2)
         ON CONFLICT (user_sub) DO NOTHING`,
        [user_sub, tz],
    );
};

/* ------------------------------------------------------------------ */
/* GET                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Returns the streak as the user should SEE it right now.
 *
 * Only approved days are counted. A day whose post is still in review adds
 * nothing, but it doesn't break the streak either: approved days on both sides of
 * it stay joined until the review ends. If the user really missed a day (or the
 * post was rejected), the stored current_streak is stale and we report 0.
 *
 * pending_today: they posted today and it's in review, so don't ask for an upload.
 */
export const get_user_streak = async (
    user_sub: string,
): Promise<UserStreakResponse> => {
    const result = await db.query(
        `WITH days AS (
            SELECT activity_date AS day, true AS counted
            FROM user_streak_days
            WHERE user_sub = $1
            UNION ALL
            SELECT pc.uploaded_on, false
            FROM post_credit pc
            WHERE pc.user_sub = $1 AND ${IN_REVIEW}
         ),
         per_day AS (
            SELECT day, BOOL_OR(counted) AS counted
            FROM days
            GROUP BY day
         ),
         -- consecutive days share the same (day - row number)
         runs AS (
            SELECT MAX(day) AS last_day, (COUNT(*) FILTER (WHERE counted))::int AS counted_days
            FROM (
                SELECT day, counted, day - ROW_NUMBER() OVER (ORDER BY day)::int AS run
                FROM per_day
            ) d
            GROUP BY run
         )
         SELECT
            s.user_sub,
            GREATEST(
                CASE WHEN s.last_activity_date >= t.today - 1 THEN s.current_streak ELSE 0 END,
                COALESCE((
                    SELECT r.counted_days FROM runs r
                    WHERE r.last_day >= t.today - 1
                    ORDER BY r.last_day DESC
                    LIMIT 1
                ), 0)
            ) AS current_streak,
            s.longest_streak,
            s.last_activity_date::text AS last_activity_date,
            s.total_active_days,
            s.timezone,
            s.created_at,
            s.updated_at,
            COALESCE(s.last_activity_date = t.today, false) AS completed_today,
            ${POSTED_TODAY_IN_REVIEW} AS pending_today
         FROM user_streaks s
         CROSS JOIN LATERAL (
            SELECT (NOW() AT TIME ZONE s.timezone)::date AS today
         ) t
         WHERE s.user_sub = $1`,
        [user_sub],
    );

    const row = result.rows[0];
    if (!row) {
        return { streak: empty_streak(user_sub), completed_today: false, pending_today: false };
    }

    const { completed_today, pending_today, ...streak } = row;
    return { streak: streak as UserStreak, completed_today, pending_today };
};

/**
 * Dates (YYYY-MM-DD) the user was active, newest first.
 * Handy for the M T W T F S S row in the UI.
 */
export const get_streak_days = async (
    user_sub: string,
    limit: number = 30,
): Promise<string[]> => {
    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 30, 1), 366);
    const result = await db.query(
        `SELECT activity_date::text AS activity_date
         FROM user_streak_days
         WHERE user_sub = $1
         ORDER BY activity_date DESC
         LIMIT $2`,
        [user_sub, safeLimit],
    );
    return result.rows.map((r: { activity_date: string }) => r.activity_date);
};

/* ------------------------------------------------------------------ */
/* UPDATE                                                              */
/* ------------------------------------------------------------------ */

/**
 * Updates the timezone used to decide what "today" means for this user.
 */
export const set_streak_timezone = async (
    user_sub: string,
    timezone: string,
): Promise<boolean> => {
    if (!is_valid_timezone(timezone)) return false;

    await db.query(
        `INSERT INTO user_streaks (user_sub, timezone)
         VALUES ($1, $2)
         ON CONFLICT (user_sub)
         DO UPDATE SET timezone = EXCLUDED.timezone, updated_at = NOW()`,
        [user_sub, timezone],
    );
    return true;
};

/**
 * Call this in the same transaction as the post insert. It doesn't count anything:
 * it remembers which day the post belongs to, so credit_approved_posts can count
 * that day once the post is approved.
 *
 * It also clears the streak reminder, because the user has done what it asks.
 */
export const queue_post_credit = async (
    client: PoolClient,
    user_sub: string,
    post_id: number,
): Promise<void> => {
    await ensure_user_streak(user_sub, "UTC", client);

    await client.query(
        `INSERT INTO post_credit (post_id, user_sub, uploaded_on)
         SELECT $2, s.user_sub, (NOW() AT TIME ZONE s.timezone)::date
         FROM user_streaks s
         WHERE s.user_sub = $1
         ON CONFLICT (post_id) DO NOTHING`,
        [user_sub, post_id],
    );

    await client.query(
        `UPDATE notifications
         SET status = 'expired'
         WHERE receiver_sub = $1
           AND action_type = 'streak_reminder'
           AND status = 'active'`,
        [user_sub],
    );
};

/**
 * Counts an approved post on the day it was uploaded. The caller owns the
 * transaction.
 *
 * - One streak day per calendar day, extra posts are no-ops
 * - A post_id can only ever count once (edits / re-approvals of the same post)
 * - The day can be in the past: it then fills the gap and joins the days around it
 * - Deleting the post later keeps the day (FK is ON DELETE SET NULL)
 * - current_streak is only reset by a newer day after a gap, never by an older one
 * - longest_streak only ever goes up
 * - Filling a gap can pass several milestones at once, and each one is granted
 */
export const record_approved_post = async (
    conn: PoolClient,
    user_sub: string,
    post_id: number,
    activity_date: string,
): Promise<StreakUpdateResponse> => {
    await ensure_user_streak(user_sub, "UTC", conn);

    // Row lock serializes concurrent credits for the same user
    const locked = await conn.query(
        `SELECT
            current_streak,
            longest_streak,
            total_active_days,
            last_activity_date IS NULL OR last_activity_date < $2::date  AS is_newest,
            COALESCE(last_activity_date = $2::date - 1, false)           AS follows_current,
            COALESCE(last_activity_date - current_streak = $2::date, false) AS precedes_current,
            COALESCE(last_activity_date = (NOW() AT TIME ZONE timezone)::date, false)
                AS completed_today
         FROM user_streaks
         WHERE user_sub = $1
         FOR UPDATE`,
        [user_sub, activity_date],
    );
    const s = locked.rows[0];

    // Unique(user_sub, activity_date) and unique(post_id) both land here
    const inserted = await conn.query(
        `INSERT INTO user_streak_days (user_sub, activity_date, post_id)
         VALUES ($1, $2::date, $3)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [user_sub, activity_date, post_id],
    );

    // That day, or this post, already counted
    if (inserted.rowCount === 0) {
        return {
            current_streak: s.current_streak,
            longest_streak: s.longest_streak,
            total_active_days: s.total_active_days,
            activity_date,
            already_completed_today: s.completed_today,
            milestone_reached: null,
        };
    }

    // How many counted days in a row touch this day on each side
    const sides = await conn.query(
        `SELECT
            COUNT(*) FILTER (WHERE side = -1 AND gap = rn)::int AS before,
            COUNT(*) FILTER (WHERE side = 1 AND gap = rn)::int  AS after
         FROM (
            SELECT
                SIGN(activity_date - $2::date) AS side,
                ABS(activity_date - $2::date)  AS gap,
                ROW_NUMBER() OVER (
                    PARTITION BY SIGN(activity_date - $2::date)
                    ORDER BY ABS(activity_date - $2::date)
                ) AS rn
            FROM user_streak_days
            WHERE user_sub = $1 AND activity_date <> $2::date
         ) d`,
        [user_sub, activity_date],
    );

    // The stored streak wins over the day rows, so existing streaks keep their length
    const before: number = s.follows_current ? s.current_streak : sides.rows[0].before;
    const after: number = s.precedes_current ? s.current_streak : sides.rows[0].after;
    const run = before + 1 + after;

    const updated = await conn.query(
        `UPDATE user_streaks
         SET current_streak     = $2,
             longest_streak     = GREATEST(longest_streak, $3),
             last_activity_date = GREATEST(last_activity_date, $4::date),
             total_active_days  = total_active_days + 1,
             updated_at         = NOW()
         WHERE user_sub = $1
         RETURNING current_streak, longest_streak, total_active_days`,
        [
            user_sub,
            s.is_newest || s.precedes_current ? run : s.current_streak,
            run,
            activity_date,
        ],
    );

    // Atomic with the streak update: same transaction (`conn`)
    const reached = Object.keys(STREAK_REWARDS)
        .map(Number)
        .filter((m) => m > Math.max(before, after) && m <= run)
        .sort((a, b) => a - b);

    const granted: StreakRewardGranted[] = [];
    for (const m of reached) {
        const reward = await grant_streak_reward(conn, user_sub, m);
        if (reward) granted.push(reward);
    }

    // null if every milestone was already claimed before
    const reward: StreakRewardGranted | null = granted.length === 0
        ? null
        : {
            milestone: granted[granted.length - 1].milestone,
            xp: granted.reduce((sum, r) => sum + r.xp, 0),
            bread: granted.reduce((sum, r) => sum + r.bread, 0),
        };

    const row = updated.rows[0];
    return {
        current_streak: row.current_streak,
        longest_streak: row.longest_streak,
        total_active_days: row.total_active_days,
        activity_date,
        already_completed_today: s.completed_today,
        milestone_reached: reached[reached.length - 1] ?? null, // celebrate in UI
        reward,
    };
};
