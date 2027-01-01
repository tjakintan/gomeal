import db from "@/services/db";
import { FeedActionCountsTypes, FeedActionType, MinimumFeedCard, UserActionedPostsType } from "@/types/feed.types";
import log_user_actions from "../user/log";
import { MediaType } from "@/types/food.types";
import { pickScope } from "./scope";
import { get_comment_count, get_comment_counts } from "./comment";


const EMPTY_COUNTS = (): FeedActionCountsTypes => ({
    post_love: 0,
    post_cook: 0,
    post_star: 0,
    post_share: 0,
    post_view: 0,
    post_comment: 0,
});


export const get_post_user_sub = async (post_id: number): Promise<string | null> => {

    const result = await db.query(
        `SELECT user_sub FROM post WHERE id = $1 LIMIT 1`,
        [post_id]
    );

    return result.rows[0]?.user_sub ?? null;

};


export const getFeedUserAction = async (post_id: number, user_sub: string): Promise<FeedActionType[]> => {

    try {

        const result = await db.query(
            `SELECT action_type 
             FROM post_actions 
             WHERE post_id = $1 AND user_sub = $2`,
            [post_id, user_sub]
        );

        const userActions: FeedActionType[] = result.rows.map(
            (row: { action_type: FeedActionType }) => row.action_type
        );

        return userActions;

    } catch (err) {

        throw new Error("failed_to_get_user_actions");
    }
};


export const setFeedActionCount = async (post_id: number, user_sub: string, action_type: FeedActionType) => {

    try {

        if (action_type === "post_view") {
            await db.query(
                `INSERT INTO post_actions (post_id, user_sub, action_type)
                VALUES ($1, $2, $3)
                ON CONFLICT (post_id, user_sub, action_type) DO NOTHING`,
                [post_id, user_sub, action_type]
            );

            return await getFeedActionCounts(post_id);
        }

        // -- optional, front end already ensures it can't be spammed
        const existing = await db.query(
            `SELECT id FROM post_actions 
            WHERE post_id=$1 AND user_sub=$2 AND action_type=$3`,
            [post_id, user_sub, action_type]
        );

        if (existing.rowCount > 0) {

            // -- if somehow, delete
            await db.query(
                `DELETE FROM post_actions 
                WHERE post_id=$1 AND user_sub=$2 AND action_type=$3`,
                [post_id, user_sub, action_type]
            );

        } else {

            await db.query(
                `INSERT INTO post_actions (post_id, user_sub, action_type) 
                VALUES ($1, $2, $3)`,
                [post_id, user_sub, action_type]
            );

        }

        const counts = await getFeedActionCounts(post_id);
        return counts;

    } catch (err) {
        
        console.error(err);
        throw new Error("failed_to_set_post_action");
    
    }

};


export const getFeedActionCounts = async (
    post_id: number
): Promise<FeedActionCountsTypes> => {
    try {
        const [countsResult, post_comment] = await Promise.all([
            db.query(
                `SELECT action_type, COUNT(*)::int AS count
                 FROM post_actions
                 WHERE post_id = $1
                 GROUP BY action_type`,
                [post_id]
            ),
            get_comment_count(post_id),
        ]);

        const action_counts: FeedActionCountsTypes = { ...EMPTY_COUNTS(), post_comment };

        countsResult.rows.forEach(
            (row: { action_type: FeedActionType; count: number }) => {
                switch (row.action_type) {
                    case "post_love":
                        action_counts.post_love = row.count;
                        break;
                    case "post_cook":
                        action_counts.post_cook = row.count;
                        break;
                    case "post_star":
                        action_counts.post_star = row.count;
                        break;
                    case "post_share":
                        action_counts.post_share = row.count;
                        break;
                    case "post_view":
                        action_counts.post_view = row.count;
                        break;
                }
            }
        );

        return action_counts;
    } catch (err) {
        console.error(err);
        throw new Error("failed_to_get_post_counts");
    }
};


const toFeedCard = (
    row: any,
    action_counts: FeedActionCountsTypes
): MinimumFeedCard => ({
    post_id: row.post_id,
    info: {
        dish_media_file: null,
        dish_media_url: row.image_url,
        dish_media_type: row.media_type,
        dish_name: row.dish_name,
        dish_description: row.description ?? "",
        dish_difficulty: row.difficulty ?? "",
    },
    dietary: row.dietary,
    num_ingredients: row.num_ingredients,
    action_counts,
    category: pickScope(row.scope_tags),
    ai_tags: row.ai_tags ?? [],
});


export const getUserPosts = async (user_sub: string, limit = 100): Promise<UserActionedPostsType> => {

    const grouped: UserActionedPostsType = {
        post_made: [],
        post_love: [],
        post_cook: [],
        post_star: [],
        post_share: [],
    };

    const madeResult = await db.query(
        `SELECT p.id AS post_id, p.dish_name, p.description, p.difficulty, p.ai_tags, p.image_url, p.media_type, p.dietary,
            COALESCE(jsonb_array_length(
                CASE
                    WHEN jsonb_typeof(p.ingredients) = 'array'
                    THEN p.ingredients
                    ELSE '[]'::jsonb
                END
            ), 0)::int AS num_ingredients,
            pe.scope_tags
        FROM post p
        LEFT JOIN post_embeddings pe ON pe.post_id = p.id
        WHERE p.user_sub = $1 AND p.status = 'active'
        ORDER BY p.id DESC
        LIMIT $2`,
        [user_sub, limit]
    );

    const actionedResult = await db.query(
        `SELECT p.id AS post_id, p.dish_name, p.description, p.difficulty, p.ai_tags, p.image_url, p.media_type,
            p.dietary,
            COALESCE(jsonb_array_length(
                CASE
                    WHEN jsonb_typeof(p.ingredients) = 'array'
                    THEN p.ingredients
                    ELSE '[]'::jsonb
                END
            ), 0)::int AS num_ingredients,
            pa.action_type, pe.scope_tags
        FROM post_actions pa
        JOIN post p ON pa.post_id = p.id
        LEFT JOIN post_embeddings pe ON pe.post_id = p.id
        WHERE pa.user_sub = $1 AND p.status = 'active'
        ORDER BY p.id DESC
        LIMIT $2`,
        [user_sub, limit]
    );

    const allPostIds = [
        ...madeResult.rows.map((r: any) => r.post_id),
        ...actionedResult.rows.map((r: any) => r.post_id),
    ];

    const uniqueIds = [...new Set(allPostIds)];

    const countsMap = Object.fromEntries(
        await Promise.all(uniqueIds.map(async (id) => [id, await getFeedActionCounts(Number(id))]))
    );

    for (const row of madeResult.rows) {
        grouped.post_made.push(toFeedCard(row, countsMap[row.post_id]));
    }

    for (const row of actionedResult.rows) {
        const actionType = row.action_type as FeedActionType;

        if (actionType === "post_view") continue;

        grouped[actionType].push(
            toFeedCard(row, countsMap[row.post_id])
        );
    }

    return grouped;
};


export const getUserActionCounts = async (user_sub: string) => {

    try {

        const result = await db.query(
            `SELECT pa.action_type, COUNT(*)::int AS count
             FROM post_actions pa
             JOIN post p ON pa.post_id = p.id
             WHERE p.user_sub = $1
             GROUP BY pa.action_type`,
            [user_sub]
        );


        const actionCounts: Record<FeedActionType, number> = {
            post_love: 0,
            post_cook: 0,
            post_star: 0,
            post_share: 0,
            post_view: 0,
        };

        result.rows.forEach(
            (row: { action_type: FeedActionType; count: number }) => {
                actionCounts[row.action_type] = row.count;
            }
        );

        return {
            num_of_likes: actionCounts.post_love,
            num_of_cooks: actionCounts.post_cook,
            num_of_stars: actionCounts.post_star,
            num_of_shares: actionCounts.post_share,
            num_of_views: actionCounts.post_view,
        };


    } catch (err) {

        console.error(err);
        throw new Error("failed_to_get_action_counts_against_user");
    }

};

export const get_post_by_id = async (post_id: number) => {

    try {

        const result = await db.query(
            `
            SELECT
                p.id, p.user_sub, p.dish_name, p.description, p.image_url, p.media_type, p.status,
                u.profile_name, u.first_name, u.last_name,
                u.profile_img_url
            FROM post p
            LEFT JOIN users u ON u.sub = p.user_sub
            WHERE p.id = $1 AND p.status = 'active'
            LIMIT 1
            `,
            [post_id]
        );

        if (!result.rows.length) return null;

        const row = result.rows[0];

        return {
            post_id: row.id,
            user_sub: row.user_sub,
            dish_name: row.dish_name,
            description: row.description,
            image_url: row.image_url,
            profile_img_url: row.profile_img_url ?? null,
            media_type: row.media_type as MediaType,
            status: row.status,
            profile_name: row.profile_name,
            first_name: row.first_name,
            last_name: row.last_name,
        };       

    } catch (err) {
        throw new Error(`failed_to_get_post_${err}`)
    }
};

export const delete_post = async (post_id: number, user_sub: string): Promise<boolean> => {
    try {
        const result = await db.query(
            `
            UPDATE post
            SET status = 'deleted', deleted_at = NOW()
            WHERE id = $1
              AND user_sub = $2
              AND status = 'active'
            RETURNING id
            `,
            [post_id, user_sub]
        );

        return (result.rowCount ?? 0) > 0;

    } catch (err) {
        console.error(err);
        throw new Error("failed_to_delete_post");
    }
};


export const restore_post = async (post_id: number, user_sub: string): Promise<boolean> => {
    try {
        const result = await db.query(
            `
            UPDATE post
            SET status = 'active', deleted_at = NULL
            WHERE id = $1
              AND user_sub = $2
              AND status = 'deleted'
              AND deleted_at > NOW() - INTERVAL '10 minutes'
            RETURNING id
            `,
            [post_id, user_sub]
        );

        return (result.rowCount ?? 0) > 0;
    } catch (err) {
        console.error(err);
        throw new Error("failed_to_restore_post");
    }
};


export const getFeedUserActionsBatch = async (
    post_ids: number[],
    user_sub: string
): Promise<Record<number, FeedActionType[]>> => {
    if (!post_ids.length) return {};

    try {
        const result = await db.query(
            `SELECT post_id, action_type
             FROM post_actions
             WHERE post_id = ANY($1::int[]) AND user_sub = $2`,
            [post_ids, user_sub]
        );

        const map: Record<number, FeedActionType[]> = {};
        for (const id of post_ids) map[id] = [];

        for (const row of result.rows as { post_id: number; action_type: FeedActionType }[]) {
            map[row.post_id].push(row.action_type);
        }

        return map;
    } catch (err) {
        console.error(err);
        throw new Error("failed_to_get_user_actions_batch");
    }
};


export const getFeedActionCountsBatch = async (
    post_ids: number[]
): Promise<Record<number, FeedActionCountsTypes>> => {
    if (!post_ids.length) return {};

    try {
        const [result, comments] = await Promise.all([
            db.query(
                `SELECT post_id, action_type, COUNT(*)::int AS count
                 FROM post_actions
                 WHERE post_id = ANY($1::int[])
                 GROUP BY post_id, action_type`,
                [post_ids]
            ),
            get_comment_counts(post_ids),
        ]);

        const map: Record<number, FeedActionCountsTypes> = {};
        for (const id of post_ids) map[id] = { ...EMPTY_COUNTS(), post_comment: comments.get(Number(id)) ?? 0 };

        for (const row of result.rows as {
            post_id: number;
            action_type: FeedActionType;
            count: number;
        }[]) {
            map[row.post_id][row.action_type] = row.count;
        }

        return map;
    } catch (err) {
        console.error(err);
        throw new Error("failed_to_get_post_counts_batch");
    }
};
