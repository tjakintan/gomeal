import db from "@/services/db";
import { PoolClient } from "pg";
import {
    MEAL_TYPES,
    MealPlanDay,
    MealType,
    UpdateMealPlanSlot,
} from "@/types/meal_plan.types";
import { APPROVED_POST_FILTER } from "../internal/moderation";
import { blockedFilter } from "./block";

/** Most days one request can ask for: a month view plus the weeks around it. */
export const MEAL_PLAN_MAX_DAYS = 62;
export const MEAL_PLAN_NOTE_MAX = 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** True for a real calendar day written as YYYY-MM-DD (so not 2026-02-30). */
export const is_valid_plan_date = (value: unknown): value is string => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    if (value < "2000-01-01") return false;

    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** Both dates must already be valid. */
export const is_valid_plan_range = (from: string, to: string): boolean => {
    const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    return days >= 1 && days <= MEAL_PLAN_MAX_DAYS;
};

export const is_meal_type = (value: unknown): value is MealType =>
    (MEAL_TYPES as readonly unknown[]).includes(value);

export const is_valid_plan_note = (value: unknown): value is string | null =>
    value === null || (typeof value === "string" && value.trim().length <= MEAL_PLAN_NOTE_MAX);

const clean_note = (note?: string | null): string | null => note?.trim() || null;

/**
 * SQL condition on post `p`: the user ($1) can see it. Their own active posts always
 * count; other people's must be approved, with neither user blocking the other.
 */
const VISIBLE_POST = `(
    p.status = 'active'
    AND (p.user_sub = $1 OR (TRUE ${APPROVED_POST_FILTER}))
    ${blockedFilter("$1", "p.user_sub")}
)`;

/** SQL condition on user_cart `c`: a cart of this user ($1), not an item inside one. */
const OWN_CART = `(
    c.user_sub = $1
    AND c.ingredient_id IS NULL
    AND c.cart_id IS NULL
)`;

/**
 * Creates the day if needed and returns its id. The update also locks the row,
 * so two edits of the same day cannot mix.
 */
const ensure_day = async (
    client: PoolClient,
    user_sub: string,
    date: string
): Promise<number> => {
    const result = await client.query(
        `INSERT INTO meal_plan_day (user_sub, plan_date)
         VALUES ($1, $2::date)
         ON CONFLICT (user_sub, plan_date)
         DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [user_sub, date]
    );
    return result.rows[0].id;
};

const attach = async (
    client: PoolClient,
    slot_id: number,
    type: "post" | "cart",
    target_id: number | null
): Promise<void> => {
    if (target_id === null) {
        await client.query(
            `DELETE FROM meal_plan_attachment
             WHERE meal_plan_slot_id = $1 AND attachment_type = $2`,
            [slot_id, type]
        );
        return;
    }

    await client.query(
        `INSERT INTO meal_plan_attachment (meal_plan_slot_id, attachment_type, post_id, cart_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (meal_plan_slot_id, attachment_type)
         DO UPDATE SET post_id = EXCLUDED.post_id, cart_id = EXCLUDED.cart_id`,
        [
            slot_id,
            type,
            type === "post" ? target_id : null,
            type === "cart" ? target_id : null,
        ]
    );
};

/* ------------------------------------------------------------------ */
/* GET                                                                 */
/* ------------------------------------------------------------------ */

/** Planned days from `from` to `to`, both included. Days without a plan are left out. */
export const get_meal_plan = async (
    user_sub: string,
    from: string,
    to: string
): Promise<MealPlanDay[]> => {
    const result = await db.query(
        `SELECT
            d.id              AS day_id,
            d.plan_date::text AS plan_date,
            d.note            AS day_note,
            s.id              AS slot_id,
            s.meal_type,
            s.note            AS slot_note,
            p.id              AS post_id,
            p.user_sub        AS post_user_sub,
            p.dish_name,
            p.image_url,
            p.media_type,
            p.difficulty,
            CASE
                WHEN jsonb_typeof(p.ingredients) = 'array'
                THEN jsonb_array_length(p.ingredients)
                ELSE 0
            END               AS post_num_ingredients,
            c.id              AS cart_id,
            c.name            AS cart_name,
            (
                SELECT COUNT(*)::int
                FROM user_cart i
                WHERE i.cart_id = c.id
                  AND i.user_sub = c.user_sub
                  AND i.ingredient_id IS NOT NULL
            )                 AS cart_num_ingredients
         FROM meal_plan_day d
         LEFT JOIN meal_plan_slot s ON s.meal_plan_day_id = d.id
         LEFT JOIN meal_plan_attachment ap
                ON ap.meal_plan_slot_id = s.id AND ap.attachment_type = 'post'
         LEFT JOIN post p ON p.id = ap.post_id AND ${VISIBLE_POST}
         LEFT JOIN meal_plan_attachment ac
                ON ac.meal_plan_slot_id = s.id AND ac.attachment_type = 'cart'
         LEFT JOIN user_cart c ON c.id = ac.cart_id AND ${OWN_CART}
         WHERE d.user_sub = $1
           AND d.plan_date BETWEEN $2::date AND $3::date
         ORDER BY d.plan_date, array_position($4::text[], s.meal_type::text)`,
        [user_sub, from, to, MEAL_TYPES]
    );

    const days = new Map<string, MealPlanDay>();

    // One row per slot, or a single row without a slot for a day that has none
    for (const row of result.rows) {
        let day = days.get(row.plan_date);

        if (!day) {
            day = {
                id: Number(row.day_id),
                date: row.plan_date,
                note: row.day_note,
                slots: [],
            };
            days.set(row.plan_date, day);
        }

        if (row.slot_id === null) continue;

        day.slots.push({
            id: Number(row.slot_id),
            meal_type: row.meal_type,
            note: row.slot_note,
            post: row.post_id === null ? null : {
                post_id: Number(row.post_id),
                user_sub: row.post_user_sub,
                dish_name: row.dish_name,
                dish_media_url: row.image_url,
                dish_media_type: row.media_type,
                dish_difficulty: row.difficulty ?? "",
                num_ingredients: row.post_num_ingredients,
            },
            cart: row.cart_id === null ? null : {
                cart_id: Number(row.cart_id),
                name: row.cart_name,
                num_ingredients: row.cart_num_ingredients,
            },
        });
    }

    return [...days.values()];
};

const get_meal_plan_day = async (
    user_sub: string,
    date: string
): Promise<MealPlanDay | null> => {
    const [day] = await get_meal_plan(user_sub, date, date);
    return day ?? null;
};

/* ------------------------------------------------------------------ */
/* UPDATE                                                              */
/* ------------------------------------------------------------------ */

/** Sets the note of a whole day, creating the day if needed. */
export const update_meal_plan_day = async (
    user_sub: string,
    date: string,
    note: string | null
): Promise<MealPlanDay | null> => {
    await db.query(
        `INSERT INTO meal_plan_day (user_sub, plan_date, note)
         VALUES ($1, $2::date, $3)
         ON CONFLICT (user_sub, plan_date)
         DO UPDATE SET note = EXCLUDED.note, updated_at = NOW()`,
        [user_sub, date, clean_note(note)]
    );

    return get_meal_plan_day(user_sub, date);
};

/**
 * Plans one meal: its note, post and cart, all or nothing. Creates the day and the
 * slot if needed. Throws post_not_found / cart_not_found when the user can't use them.
 */
export const update_meal_plan_slot = async (
    user_sub: string,
    date: string,
    meal_type: MealType,
    updates: UpdateMealPlanSlot
): Promise<MealPlanDay | null> => {
    const { note, post_id, cart_id } = updates;
    const client: PoolClient = await db.connect();

    try {
        await client.query("BEGIN");

        if (post_id != null) {
            const post = await client.query(
                `SELECT 1 FROM post p WHERE p.id = $2 AND ${VISIBLE_POST}`,
                [user_sub, post_id]
            );
            if (!post.rows[0]) throw new Error("post_not_found");
        }

        if (cart_id != null) {
            const cart = await client.query(
                `SELECT 1 FROM user_cart c WHERE c.id = $2 AND ${OWN_CART} FOR KEY SHARE`,
                [user_sub, cart_id]
            );
            if (!cart.rows[0]) throw new Error("cart_not_found");
        }

        const day_id = await ensure_day(client, user_sub, date);

        const slot = await client.query(
            `INSERT INTO meal_plan_slot (meal_plan_day_id, meal_type, note)
             VALUES ($1, $2, $3)
             ON CONFLICT (meal_plan_day_id, meal_type)
             DO UPDATE SET
                note = CASE WHEN $4::boolean THEN EXCLUDED.note ELSE meal_plan_slot.note END,
                updated_at = NOW()
             RETURNING id`,
            [day_id, meal_type, clean_note(note), note !== undefined]
        );
        const slot_id = slot.rows[0].id;

        if (post_id !== undefined) await attach(client, slot_id, "post", post_id);
        if (cart_id !== undefined) await attach(client, slot_id, "cart", cart_id);

        await client.query("COMMIT");
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }

    return get_meal_plan_day(user_sub, date);
};

/* ------------------------------------------------------------------ */
/* DELETE                                                              */
/* ------------------------------------------------------------------ */

/** Removes a day with all its meals. False when there was nothing to remove. */
export const delete_meal_plan_day = async (
    user_sub: string,
    date: string
): Promise<boolean> => {
    const result = await db.query(
        `DELETE FROM meal_plan_day
         WHERE user_sub = $1 AND plan_date = $2::date`,
        [user_sub, date]
    );
    return (result.rowCount ?? 0) > 0;
};

/** Removes one meal and returns the day as it is afterwards, or null when there was no such meal. */
export const delete_meal_plan_slot = async (
    user_sub: string,
    date: string,
    meal_type: MealType
): Promise<MealPlanDay | null> => {
    const result = await db.query(
        `DELETE FROM meal_plan_slot s
         USING meal_plan_day d
         WHERE d.id = s.meal_plan_day_id
           AND d.user_sub = $1
           AND d.plan_date = $2::date
           AND s.meal_type = $3`,
        [user_sub, date, meal_type]
    );
    if (!result.rowCount) return null;

    return get_meal_plan_day(user_sub, date);
};
