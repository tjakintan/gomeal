import db from "@/services/db";

export const is_valid_rating = (value: unknown): value is number | null =>
    value === null || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 5);

/** A visit that is nothing but a rating from the map, so without anything they wrote or ate. */
const ONLY_RATED = `
    v.restaurant_id = $1 AND v.user_sub = $2 AND v.review IS NULL
    AND NOT EXISTS (SELECT 1 FROM restaurant_visit_dish d WHERE d.visit_id = v.id)
`;

/**
 * What a user gives a restaurant, in stars. There is one such visit for each user, which changes
 * with them. null takes it back. False when there is no such restaurant.
 */
export const set_rating = async (restaurant_id: number, user_sub: string, rating: number | null): Promise<boolean> => {
    const client = await db.connect();
    try {
        await client.query("BEGIN");
        // Two quick taps must not add two visits
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`restaurant_rating:${restaurant_id}:${user_sub}`]);

        const { rowCount: exists } = await client.query(
            `SELECT 1 FROM restaurant WHERE id = $1 AND is_active`,
            [restaurant_id]
        );
        if (exists) {
            await client.query(`DELETE FROM restaurant_visit v WHERE ${ONLY_RATED}`, [restaurant_id, user_sub]);
            if (rating !== null) {
                await client.query(
                    `INSERT INTO restaurant_visit (restaurant_id, user_sub, rating) VALUES ($1, $2, $3)`,
                    [restaurant_id, user_sub, rating]
                );
            }
        }
        await client.query("COMMIT");
        return exists > 0;
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
};
