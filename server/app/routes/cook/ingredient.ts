import db from "@/services/db";
import { Ingredient, IngredientInput, TrendingCursor, TrendingIngredient, TrendingIngredientPage } from "@/types/food.types";

type DbClient = Awaited<ReturnType<typeof db.connect>>;

const normalizeIngredientName = (name: string) => {
    return name
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ")
        .replace(/s$/, "");
};

export const _create_ingredient = async (
    client: DbClient,
    ingredients: IngredientInput[]
): Promise<{ ingredient_id: number }[]> => {
    if (!ingredients.length) {
        return [];
    }

    const ingredientIds: { ingredient_id: number }[] = [];

    for (const input of ingredients) {
        const name = input.name.trim();

        if (!name) {
            continue;
        }

        const source = input.source?.trim() || "manual";
        const normalizedName = normalizeIngredientName(name);

        const result = await client.query(
            `
            INSERT INTO ingredient (
                source,
                name,
                normalized_name,
                category,
                media_url
            )
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (source, lower(name))
            DO UPDATE SET
                normalized_name = EXCLUDED.normalized_name,
                category = COALESCE(EXCLUDED.category, ingredient.category),
                media_url = COALESCE(EXCLUDED.media_url, ingredient.media_url),
                updated_at = now()
            RETURNING id AS ingredient_id;
            `,
            [
                source,
                name,
                normalizedName,
                input.category ?? null,
                input.media_url ?? null,
            ]
        );

        ingredientIds.push({
            ingredient_id: Number(result.rows[0].ingredient_id),
        });
    }

    return ingredientIds;
};

export const _find_ingredient = async (query: string): Promise<Ingredient[]> => {
    if (query.trim().length < 3) return [];

    const normalizedQuery = query.trim().toLowerCase();

    const result = await db.query(
        `SELECT
            id,
            name,
            normalized_name,
            source,
            category,
            media_url,
            price
         FROM ingredient
         WHERE
            normalized_name LIKE $1
            OR LOWER(name) LIKE $2
         ORDER BY
            CASE WHEN normalized_name LIKE $1 THEN 0 ELSE 1 END
         LIMIT 20`,
        [`${normalizedQuery}%`, `%${normalizedQuery}%`]
    );

    return result.rows.map((row: Ingredient & { id: number }) => ({
        id: row.id,
        name: row.name ?? "",
        normalized_name: row.normalized_name ?? null,
        source: row.source ?? null,
        category: row.category ?? null,
        media_url: row.media_url ?? null,
        price: row.price != null ? Number(row.price) : null,
    }));
};

export const _get_ingredients_by_id = async ({
    post_id,
    ingredient_id,
}: { post_id?: number; ingredient_id?: number }): Promise<Ingredient[]> => {
    const client = await db.connect();

    try {

        if (post_id) {

            const result = await client.query(
                `
                SELECT ingredients
                FROM post
                WHERE id = $1;
                `,
                [post_id]
            );

            return result.rows[0]?.ingredients ?? [];
        }

        if (ingredient_id) {
            const result = await client.query(
                `
                SELECT
                    id,
                    source,
                    name,
                    normalized_name,
                    category,
                    media_url,
                    price
                FROM ingredient
                WHERE id = $1;
                `,
                [ingredient_id]
            );

            return result.rows.map((row: any) => ({
                id: Number(row.id),
                source: row.source ?? null,
                name: row.name ?? "",
                normalized_name: row.normalized_name ?? null,
                category: row.category ?? null,
                media_url: row.media_url ?? null,
                price: row.price !== null ? Number(row.price) : null,
            }));
        }

        return [];
    } finally {
        client.release();
    }
};



/**

/**
 * Returns the most frequently used ingredients across recent posts.
 *
 * Trending = total number of times an ingredient appears
 * across posts within the last `days` days.
 *
 * Also returns the number of distinct posts containing each ingredient.
 *
 * Ordered by occurrence_count DESC, then id ASC.
 *
 * @param days   Look-back window in days. Clamped to 1-90, default 30.
 * @param limit  Page size. Clamped to 1-50, default 10.
 * @param cursor Last row of the previous page, or null.
 */
export const _get_trending_ingredients = async ({
    days = 30,
    limit = 10,
    cursor = null,
}: {
    days?: number;
    limit?: number;
    cursor?: TrendingCursor | null;
} = {}): Promise<TrendingIngredientPage> => {

    const safeDays = Math.min(Math.max(Math.floor(days) || 30, 1), 90);
    const pageSize = Math.min(Math.max(Math.floor(limit) || 10, 1), 50);

    const result = await db.query(
        `
        SELECT
            i.id,
            i.name,
            i.normalized_name,
            i.source,
            i.category,
            i.media_url,
            i.price,

            COUNT(*)::int AS occurrence_count,
            COUNT(DISTINCT p.id)::int AS post_count

        FROM post p

        CROSS JOIN LATERAL jsonb_array_elements(p.ingredients) AS elem

        JOIN ingredient i
            ON i.id = (elem->>'id')::bigint

        WHERE
            jsonb_typeof(p.ingredients) = 'array'
            AND p.created_at >= NOW() - make_interval(days => $1::int)

        GROUP BY
            i.id,
            i.name,
            i.normalized_name,
            i.source,
            i.category,
            i.media_url,
            i.price

        HAVING
            $2::int IS NULL
            OR COUNT(*) < $2::int
            OR (
                COUNT(*) = $2::int
                AND i.id > $3::bigint
            )

        ORDER BY
            occurrence_count DESC,
            i.id ASC

        LIMIT $4
        `,
        [
            safeDays,
            cursor?.occurrence_count ?? null,
            cursor?.id ?? null,
            pageSize + 1,
        ],
    );

    const hasMore = result.rows.length > pageSize;
    const pageRows = result.rows.slice(0, pageSize);

    const ingredients: TrendingIngredient[] = pageRows.map((row: any) => ({
        id: Number(row.id),
        name: row.name ?? "",
        normalized_name: row.normalized_name ?? null,
        source: row.source ?? null,
        category: row.category ?? null,
        media_url: row.media_url ?? null,
        price: row.price != null ? Number(row.price) : null,
        occurrence_count: row.occurrence_count,
        post_count: row.post_count,
    }));

    const last = ingredients[ingredients.length - 1];

    return {
        ingredients,
        hasMore,
        nextCursor: hasMore && last
            ? {
                occurrence_count: last.occurrence_count,
                id: last.id,
            }
            : null,
    };
};
