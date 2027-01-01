import db from "@/services/db";

import {
    FeedActionCountsTypes,
    FeedCard,
    FeedDBRow,
    FullPost,
} from "@/types/feed.types";

import {
    getFeedActionCounts,
    getFeedUserAction,
} from "./actions";

import {
    DietaryData,
    DishInfoData,
    Ingredient,
    MediaType,
    StepData,
} from "@/types/food.types";

import { Avatar } from "@/types/user.types";
import { BLOCKED_USER_FILTER } from "../user/block";
import { parseNutrition } from "@/utils/food";
import { SHARE_BASE } from "../share/share";
import { pickScope } from "./scope";
import { buildVideoAsset } from "@/utils/video";
import { APPROVED_POST_FILTER } from "../internal/moderation";

/* -------------------------------------------------------------------------- */
/* FEED                                                                         */
/* -------------------------------------------------------------------------- */

export const fetch_feed_post = async (
    limit: number,
    user_sub: string
): Promise<FeedCard[]> => {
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
                p.dietary,
                p.media_type,
                p.media_duration,
                jsonb_array_length(p.ingredients) AS num_ingredients,

                u.profile_name,
                u.profile_img_url AS profile_image_url,
                u.first_name AS "firstName",
                u.last_name AS "lastName",
                u.level,
                u.xp,
                u.badge,
                u.tag_color,
                u.avatar,

                pe.scope_tags,

                va.status AS video_status,
                va.renditions AS video_renditions

            FROM post p

            JOIN users u
                ON p.user_sub = u.sub

            LEFT JOIN post_embeddings pe
                ON pe.post_id = p.id

            LEFT JOIN video va
                ON va.video_id = p.video_id

            WHERE p.status = 'active'
            ${BLOCKED_USER_FILTER}
            ${APPROVED_POST_FILTER}

            ORDER BY p.created_at DESC
            LIMIT $1`,
            [limit, user_sub]
        );

        const rows = result.rows as FeedDBRow[];

        const feedCards: FeedCard[] = await Promise.all(
            rows.map(async (row): Promise<FeedCard> => {
                const [action_counts, user_actions] = await Promise.all([
                    getFeedActionCounts(row.id),
                    getFeedUserAction(row.id, user_sub),
                ]);

                return {
                    post_id: row.id,
                    user_sub: row.user_sub,
                    firstName: row.firstName,
                    lastName: row.lastName,

                    info: {
                        dish_media_file: null,
                        dish_media_url: row.image_url,
                        dish_media_type: row.media_type as MediaType,
                        dish_media_duration: row.media_duration ?? null,

                        dish_video: buildVideoAsset(
                            row.image_url,
                            row.video_status,
                            row.video_renditions
                        ),

                        dish_name: row.dish_name,
                        dish_description: row.description,
                        dish_difficulty: row.difficulty as
                            | "Easy"
                            | "Medium"
                            | "Hard"
                            | "",
                    } as DishInfoData,

                    dietary: row.dietary as DietaryData,
                    num_ingredients: Number(row.num_ingredients),

                    profile_name: row.profile_name,
                    profile_image_url: row.profile_image_url,

                    level: row.level,
                    xp: row.xp,
                    badge: row.badge,
                    avatar: (row.avatar as Avatar) ?? null,

                    action_counts: action_counts as FeedActionCountsTypes,
                    tag_color: row.tag_color,
                    user_actions,

                    category: pickScope(row.scope_tags),
                    ai_tags: row.ai_tags ?? [],
                };
            })
        );

        return feedCards;
    } catch (err) {
        console.error("[fetchFeedPosts] Database query failed:", err);
        throw err;
    }
};

/* -------------------------------------------------------------------------- */
/* FEED CARD BY ID                                                              */
/* -------------------------------------------------------------------------- */

export const fetch_feed_post_by_id_feed_card = async (
    post_id: number,
    user_sub: string
): Promise<FeedCard> => {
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
                p.dietary,
                p.media_type,
                p.media_duration,
                jsonb_array_length(p.ingredients) AS num_ingredients,

                u.profile_name,
                u.profile_img_url AS profile_image_url,
                u.first_name AS "firstName",
                u.last_name AS "lastName",
                u.level,
                u.xp,
                u.badge,
                u.tag_color,
                u.avatar,

                pe.scope_tags,

                va.status AS video_status,
                va.renditions AS video_renditions

            FROM post p

            JOIN users u
                ON p.user_sub = u.sub

            LEFT JOIN post_embeddings pe
                ON pe.post_id = p.id

            LEFT JOIN video va
                ON va.video_id = p.video_id

            WHERE p.id = $1
                AND p.status = 'active'
                ${BLOCKED_USER_FILTER}
                ${APPROVED_POST_FILTER}

            LIMIT 1`,
            [post_id, user_sub]
        );

        if (result.rows.length === 0) {
            throw new Error(`Feed post ${post_id} not found`);
        }

        const row = result.rows[0] as FeedDBRow;

        const [action_counts, user_actions] = await Promise.all([
            getFeedActionCounts(row.id),
            getFeedUserAction(row.id, user_sub),
        ]);

        return {
            post_id: row.id,
            user_sub: row.user_sub,
            firstName: row.firstName,
            lastName: row.lastName,

            info: {
                dish_media_file: null,
                dish_media_url: row.image_url,
                dish_media_type: row.media_type as MediaType,
                dish_media_duration: row.media_duration ?? null,

                dish_video: buildVideoAsset(
                    row.image_url,
                    row.video_status,
                    row.video_renditions
                ),

                dish_name: row.dish_name,
                dish_description: row.description,
                dish_difficulty: row.difficulty as
                    | "Easy"
                    | "Medium"
                    | "Hard"
                    | "",
            } as DishInfoData,

            dietary: row.dietary as DietaryData,
            num_ingredients: Number(row.num_ingredients),

            profile_name: row.profile_name,
            profile_image_url: row.profile_image_url,

            level: row.level,
            xp: row.xp,
            badge: row.badge,
            avatar: (row.avatar as Avatar) ?? null,

            action_counts: action_counts as FeedActionCountsTypes,
            tag_color: row.tag_color,
            user_actions,

            category: pickScope(row.scope_tags),
            ai_tags: row.ai_tags ?? [],
        };
    } catch (err) {
        console.error("[fetchFeedPostById] Database query failed:", err);
        throw err;
    }
};

/* -------------------------------------------------------------------------- */
/* FULL POST                                                                     */
/* -------------------------------------------------------------------------- */

export const fetch_post_by_id_full_post = async (
    post_id: number,
    user_sub: string
): Promise<FullPost> => {
    try {
        const result = await db.query(
            `SELECT
                p.id,
                p.dish_name,
                p.description,
                p.difficulty,
                p.ai_tags,
                p.image_url,
                p.media_type,
                p.media_duration,
                p.dietary,
                p.nutrition,
                p.user_sub,
                p.ingredients,
                p.steps,

                u.profile_name,
                u.profile_img_url AS profile_image_url,
                u.first_name AS "firstName",
                u.last_name AS "lastName",
                u.level,
                u.xp,
                u.badge,
                u.avatar,

                pe.scope_tags,

                va.status AS video_status,
                va.renditions AS video_renditions

            FROM post p

            JOIN users u
                ON p.user_sub = u.sub

            LEFT JOIN post_embeddings pe
                ON pe.post_id = p.id

            LEFT JOIN video va
                ON va.video_id = p.video_id

            WHERE p.id = $1
                AND p.status = 'active'
                ${BLOCKED_USER_FILTER}
                AND (p.user_sub = $2 OR (TRUE ${APPROVED_POST_FILTER}))
            `,
            [post_id, user_sub]
        );

        if (result.rows.length === 0) {
            throw new Error(`Post ${post_id} not found`);
        }

        const row = result.rows[0];

        const [action_counts, user_actions] = await Promise.all([
            getFeedActionCounts(row.id),
            getFeedUserAction(row.id, user_sub),
        ]);

        return {
            post_id: row.id,
            user_sub: row.user_sub,
            firstName: row.firstName,
            lastName: row.lastName,

            info: {
                dish_media_file: null,
                dish_media_url: row.image_url,
                dish_media_type: row.media_type as MediaType,
                dish_media_duration: row.media_duration ?? null,

                dish_video: buildVideoAsset(
                    row.image_url,
                    row.video_status,
                    row.video_renditions
                ),

                dish_name: row.dish_name,
                dish_description: row.description,
                dish_difficulty: row.difficulty as
                    | "Easy"
                    | "Medium"
                    | "Hard"
                    | "",
            } as DishInfoData,

            dietary: row.dietary as DietaryData,
            num_ingredients: row.ingredients.length,

            nutrition: [parseNutrition(row.nutrition)],

            profile_name: row.profile_name,
            profile_image_url: row.profile_image_url,

            level: row.level,
            xp: row.xp,
            badge: row.badge,
            avatar: (row.avatar as Avatar) ?? null,

            action_counts: action_counts as FeedActionCountsTypes,
            user_actions,

            category: pickScope(row.scope_tags),
            ai_tags: row.ai_tags ?? [],

            ingredients: row.ingredients as Ingredient[],
            steps: row.steps as StepData[],
        };
    } catch (err) {
        console.error("[fetchPostById] Database query failed:", err);
        throw err;
    }
};

/* -------------------------------------------------------------------------- */
/* POST IMAGE URL                                                               */
/* -------------------------------------------------------------------------- */

export const fetch_post_image_url = async (
    post_id: number
): Promise<string | null> => {
    try {
        const result = await db.query(
            `
            SELECT p.image_url, p.media_type
            FROM post p
            WHERE p.id = $1
                AND p.status = 'active'
                ${APPROVED_POST_FILTER}
            LIMIT 1
            `,
            [post_id]
        );

        if (result.rows.length === 0) {
            return null;
        }

        const post = result.rows[0];

        if (post.media_type === "video") {
            return `${SHARE_BASE}/${post_id}/thumbnail.png`;
        }

        return post.image_url ?? null;
    } catch (err) {
        console.error("[FetchPostImageUrl] Database query failed:", err);
        throw err;
    }
};