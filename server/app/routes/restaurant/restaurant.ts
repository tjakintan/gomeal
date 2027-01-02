import db from "@/services/db";
import { Restaurant, RestaurantDetails } from "@/types/restaurant.types";
import { with_extras } from "./extras";

export const RESTAURANT_COLUMNS = `
    r.id, r.name, r.description, r.cuisine, r.price_level, r.latitude, r.longitude, r.phone, r.website
`;

// bigint comes out of the database as a string
export const toRestaurant = (row: any): Restaurant => ({
    id: Number(row.id),
    name: row.name,
    description: row.description,
    cuisine: row.cuisine,
    price_level: row.price_level,
    latitude: row.latitude,
    longitude: row.longitude,
    phone: row.phone,
    website: row.website,
});

/** null when there is no such restaurant. */
export const get_restaurant = async (id: number, user_sub: string): Promise<RestaurantDetails | null> => {
    const [restaurant, dishes] = await Promise.all([
        db.query(
            `SELECT ${RESTAURANT_COLUMNS},
                EXISTS (
                    SELECT 1 FROM restaurant_favorite f
                    WHERE f.restaurant_id = r.id AND f.user_sub = $2
                ) AS is_favorite,
                v.rating,
                v.rating_count,
                v.my_rating
             FROM restaurant r
             CROSS JOIN LATERAL (
                SELECT
                    ROUND(AVG(latest.rating), 1)::float8 AS rating,
                    COUNT(*)::int AS rating_count,
                    (MAX(latest.rating) FILTER (WHERE latest.user_sub = $2))::float8 AS my_rating
                FROM (
                    SELECT DISTINCT ON (user_sub) user_sub, rating
                    FROM restaurant_visit
                    WHERE restaurant_id = r.id AND rating IS NOT NULL
                      AND status = 'published' AND visibility = 'public'
                    ORDER BY user_sub, visited_at DESC, id DESC
                ) latest
             ) v
             WHERE r.id = $1 AND r.is_active`,
            [id, user_sub]
        ),
        db.query(
            `SELECT id, name, description, category
             FROM restaurant_dish
             WHERE restaurant_id = $1 AND is_active
             ORDER BY category NULLS LAST, name`,
            [id]
        ),
    ]);

    const row = restaurant.rows[0];
    if (!row) return null;

    const [known] = await with_extras([toRestaurant(row)]);
    return {
        ...known,
        is_favorite: row.is_favorite,
        rating: row.rating,
        rating_count: row.rating_count,
        my_rating: row.my_rating,
        dishes: dishes.rows.map((dish: any) => ({ ...dish, id: Number(dish.id) })),
    };
};
