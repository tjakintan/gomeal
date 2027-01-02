import db from "@/services/db";
import { Restaurant } from "@/types/restaurant.types";
import { RESTAURANT_COLUMNS, toRestaurant } from "./restaurant";

/** Newest first. */
export const get_favorites = async (user_sub: string): Promise<Restaurant[]> => {
    const { rows } = await db.query(
        `SELECT ${RESTAURANT_COLUMNS}
         FROM restaurant_favorite f
         JOIN restaurant r ON r.id = f.restaurant_id AND r.is_active
         WHERE f.user_sub = $1
         ORDER BY f.created_at DESC`,
        [user_sub]
    );
    return rows.map(toRestaurant);
};

/** False when there is no such restaurant. */
export const add_favorite = async (restaurant_id: number, user_sub: string): Promise<boolean> => {
    const { rowCount } = await db.query(
        `INSERT INTO restaurant_favorite (user_sub, restaurant_id)
         SELECT $2, id FROM restaurant WHERE id = $1 AND is_active
         ON CONFLICT (user_sub, restaurant_id) DO UPDATE SET user_sub = EXCLUDED.user_sub`,
        [restaurant_id, user_sub]
    );
    return rowCount > 0;
};

export const remove_favorite = async (restaurant_id: number, user_sub: string): Promise<void> => {
    await db.query(
        `DELETE FROM restaurant_favorite WHERE restaurant_id = $1 AND user_sub = $2`,
        [restaurant_id, user_sub]
    );
};
