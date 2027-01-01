import db from "@/services/db";
import { ReelFeedCard, FeedActionCountsTypes, ReelDBRow } from "@/types/feed.types";
import { DishInfoData, NutritionData, StepData } from "@/types/food.types";
import { getFeedActionCounts, getFeedUserAction } from "./actions";
import { get_comment_counts } from "./comment";
import { BLOCKED_USER_FILTER } from "../user/block";
import { parseNutrition } from "@/utils/food";
import { buildVideoAsset } from "@/utils/video";
import { APPROVED_POST_FILTER } from "../internal/moderation";

export const fetch_reel_post = async (limit: number, user_sub: string): Promise<ReelFeedCard[]> => {
    
    try {
        
        const result = await db.query(
            `SELECT
                p.id,
                p.user_sub,
                p.dish_name,
                p.description,
                p.difficulty,
                p.ai_tags,
                p.image_url,
                p.media_type,
                p.media_duration,
                p.dietary,
                p.nutrition,
                p.steps,
                u.profile_name,
                u.first_name AS "firstName",
                u.last_name AS "lastName",
                u.level,
                u.xp,
                u.badge,
                u.avatar,

                va.status AS video_status,
                va.renditions AS video_renditions

            FROM post p
            JOIN users u ON p.user_sub = u.sub
            LEFT JOIN video va ON va.video_id = p.video_id
            WHERE p.status = 'active'
            ${BLOCKED_USER_FILTER}
            ${APPROVED_POST_FILTER}
            ORDER BY p.created_at DESC
            LIMIT $1`,
            [limit, user_sub]
        );

        const rows = result.rows as any[];
        const cards = await Promise.all(

            rows.map(async (row): Promise<ReelFeedCard> => {

                const action_counts = await getFeedActionCounts( row.id);
                const user_actions = await getFeedUserAction(row.id, user_sub);

                return {

                    post_id: row.id,
                    user_sub: row.user_sub,
                    firstName: row.firstName,
                    lastName: row.lastName,
                    level: row.level,
                    xp: row.xp,
                    badge: row.badge,
                    profile_name: row.profile_name,
                    avatar: row.avatar,
                    dietary: row.dietary,
                    nutrition: [parseNutrition(row.nutrition)],
                    steps: row.steps as StepData[],
                    ai_tags: row.ai_tags ?? [],
                    info: {
                        dish_media_file: null,
                        dish_media_url: row.image_url,
                        dish_name: row.dish_name,
                        dish_media_type: row.media_type,
                        dish_media_duration: row.media_duration ?? null,
                        dish_video: buildVideoAsset(
                            row.image_url,
                            row.video_status,
                            row.video_renditions
                        ),
                        dish_description: row.description,
                        dish_difficulty: row.difficulty as "Easy" | "Medium" | "Hard" | "",
                    } as DishInfoData,
                    action_counts: action_counts as FeedActionCountsTypes,
                    user_actions,
                };

            })
        );

        return cards;

    } catch (err) {

        console.error("[fetchReelPosts] Database query failed:", err);
        throw err;

    }
};

export const fetch_reel_posts_by_ids = async (
    post_ids: number[],
    user_sub: string
): Promise<ReelFeedCard[]> => {

    if (!post_ids.length) return [];

    const result = await db.query(
        `SELECT
            p.id,
            p.user_sub,
            p.dish_name,
            p.description,
            p.difficulty,
            p.ai_tags,
            p.image_url,
            p.media_type,
            p.media_duration,
            p.dietary,
            p.nutrition,
            p.steps,
            u.profile_name,
            u.first_name AS "firstName",
            u.last_name AS "lastName",
            u.level,
            u.xp,
            u.badge,
            u.avatar,

            COUNT(DISTINCT CASE WHEN fa.action_type = 'post_love' THEN fa.id END)::int AS post_love,
            COUNT(DISTINCT CASE WHEN fa.action_type = 'post_star' THEN fa.id END)::int AS post_star,
            COUNT(DISTINCT CASE WHEN fa.action_type = 'post_cook' THEN fa.id END)::int AS post_cook,
            COUNT(DISTINCT CASE WHEN fa.action_type = 'post_share' THEN fa.id END)::int AS post_share,
            COUNT(DISTINCT CASE WHEN fa.action_type = 'post_view' THEN fa.id END)::int AS post_view,

            COALESCE(
                JSONB_AGG(DISTINCT fa2.action_type)
                    FILTER (WHERE fa2.action_type IS NOT NULL),
                '[]'::jsonb
            ) AS user_actions,

            va.status AS video_status,
            va.renditions AS video_renditions

        FROM post p
        JOIN users u ON p.user_sub = u.sub
        LEFT JOIN video va ON va.video_id = p.video_id
        LEFT JOIN post_actions fa
            ON fa.post_id = p.id
        LEFT JOIN post_actions fa2
            ON fa2.post_id = p.id
            AND fa2.user_sub = $2
        WHERE p.id = ANY($1)
            AND p.status = 'active'
            ${BLOCKED_USER_FILTER}
            ${APPROVED_POST_FILTER}
        GROUP BY p.id, u.sub, va.video_id`,
        [post_ids, user_sub]
    );

    const rows = result.rows as ReelDBRow[];
    const rowMap = new Map(rows.map((r) => [r.id, r]));
    const comments = await get_comment_counts(rows.map((r) => Number(r.id)));
    

    return post_ids
        .map((id) => {
            const row = rowMap.get(id);
            if (!row) return null;
            return {
                post_id: row.id,
                user_sub: row.user_sub,
                firstName: row.firstName,
                lastName: row.lastName,
                level: row.level,
                xp: row.xp,
                badge: row.badge,
                profile_name: row.profile_name,
                avatar: row.avatar,
                dietary: row.dietary,
                nutrition: [parseNutrition(row.nutrition)],
                steps: row.steps as StepData[],
                ai_tags: row.ai_tags ?? [],
                info: {
                    dish_media_file: null,
                    dish_media_url: row.image_url,
                    dish_name: row.dish_name,
                    dish_media_type: row.media_type,
                    dish_media_duration: row.media_duration ?? null,
                    dish_video: buildVideoAsset(
                        row.image_url,
                        row.video_status,
                        row.video_renditions
                    ),
                    dish_description: row.description,
                    dish_difficulty: row.difficulty,
                } as DishInfoData,
                action_counts: {
                    post_love: row.post_love,
                    post_star: row.post_star,
                    post_cook: row.post_cook,
                    post_share: row.post_share,
                    post_view: row.post_view,
                    post_comment: comments.get(Number(row.id)) ?? 0,
                } as FeedActionCountsTypes,
                user_actions: row.user_actions ?? [],
            } as ReelFeedCard;
        })
        .filter(Boolean) as ReelFeedCard[];
};
