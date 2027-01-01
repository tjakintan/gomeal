import db from "@/services/db";
import { _create_ingredient } from "../cook/ingredient";
import {
    DietaryData,
    IngredientInput,
    NutritionData,
    StepData
} from "@/types/food.types";
import { AiTag } from "@/types/feed.types";
import { queue_post_credit } from "../user/streak";
import { getVideoId } from "../internal/video";

const AI_TAGS: readonly AiTag[] = ["description", "ingredients", "steps", "dietary", "nutrition"];

/** Only known parts, each once. An older app sends none. */
export const parseAiTags = (tags: unknown): AiTag[] =>
    Array.isArray(tags) ? AI_TAGS.filter((tag) => tags.includes(tag)) : [];

const upload = async (
    user_sub: string,
    dish_name: string,
    description: string,
    difficulty: string,
    image_url: string,
    media_type: string,
    ingredients: IngredientInput[],
    steps: StepData[],
    nutrition: NutritionData[],
    dietary: DietaryData[],
    media_duration: number | null = null,
    ai_tags: AiTag[] = []
): Promise<{ post_id: string }[]> => {

    const client = await db.connect();

    try {
        await client.query("BEGIN");

        const _dietary =
            dietary != null ? JSON.stringify(dietary) : null;

        const video_id =
            media_type === "video"
                ? getVideoId(image_url, user_sub)
                : null;

        if (media_type === "video" && !video_id) {
            throw new Error("Invalid video URL or video ownership mismatch");
        }

        if (video_id) {
            await client.query(
                `
                INSERT INTO video (
                    video_id,
                    user_sub,
                    status,
                    renditions,
                    duration,
                    updated_at
                )
                VALUES ($1, $2, 'processing', '[]'::jsonb, $3, now())
                ON CONFLICT (video_id) DO NOTHING;
                `,
                [video_id, user_sub, media_duration]
            );
        }

        const result = await client.query(`
            INSERT INTO post (
                user_sub,
                dish_name,
                description,
                difficulty,
                image_url,
                media_type,
                video_id,
                ingredients,
                steps,
                nutrition,
                dietary,
                media_duration,
                ai_tags
            )
            VALUES (
                $1, $2, $3, $4, $5, $6, $7,
                $8::jsonb,
                $9::jsonb,
                $10::jsonb,
                $11::jsonb,
                $12,
                $13::text[]
            )
            RETURNING id AS post_id;
            `,
            [
                user_sub,
                dish_name,
                description,
                difficulty,
                image_url,
                media_type,
                video_id,
                JSON.stringify(ingredients ?? []),
                JSON.stringify(steps ?? []),
                JSON.stringify(nutrition),
                _dietary,
                media_duration,
                ai_tags,
            ]
        );

        const post_id = result.rows[0].post_id;

        // Counts toward the streak and rewards only once it's approved
        await queue_post_credit(client, user_sub, Number(post_id));

        await client.query("COMMIT");

        return [{ post_id }];

    } catch (err: any) {
        await client.query("ROLLBACK");
        console.error("Upload error", err.detail ?? err.message);
        throw err;

    } finally {
        client.release();
    }
};

export default upload;
