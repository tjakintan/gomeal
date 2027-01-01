import db from "@/services/db";
import { get_user_global_rank } from "./leaderboard";
import { getUserPosts, getUserActionCounts } from "../feed/actions";
import { ProfilePreview, ProfileResponse, UltraMinimumProfile, } from "@/types/profile.types";
import { VIDEO_ORIGINAL_RE } from "@/types/media.types";

export const getProfile = async (user_sub: string): Promise<ProfileResponse> => {

    try {

        const userResult = await db.query(
            `SELECT
                sub,
                email,
                profile_name,
                first_name,
                DATE_PART('year', AGE(dob))::int AS age,
                last_name,
                avatar,
                profile_img_url,
                tag_color,
                bio,
                website,
                level,
                xp,
                badge,
                bread,
                created_at AS date_joined,
                favorite_food
            FROM users
            WHERE sub = $1
            AND status = 'active'
            LIMIT 1`,
            [user_sub]
        );

        if (userResult.rowCount === 0) {
            throw new Error("user_not_found");
        }

        const user = userResult.rows[0];

        const postCountResult = await db.query(
            `SELECT COUNT(*)::int AS num_posts
             FROM post
             WHERE user_sub = $1 AND status = 'active'`,
            [user_sub]
        );

        const [actionCounts, activity, global_rank] = await Promise.all([
            getUserActionCounts(user_sub),
            getUserPosts(user_sub),
            get_user_global_rank(user_sub),
        ]);

        const response: ProfileResponse = {
            profile: {
                sub: user.sub,
                email: user.email,
                profile_name: user.profile_name,
                firstName: user.first_name,
                lastName: user.last_name,
                age: user.age,
                avatar: user.avatar,
                profile_img_url: user.profile_img_url ?? null,
                tag_color: user.tag_color ?? null,
                bio: user.bio ?? "",
                website: user.website ?? "",
                level: user.level,
                xp: user.xp,
                badge: user.badge,
                bread: user.bread,
                date_joined: user.date_joined,
                favorite_food: user.favorite_food
            },
            stats: {
                num_posts: postCountResult.rows[0].num_posts,
                num_likes: actionCounts.num_of_likes,
                num_cooks: actionCounts.num_of_cooks,
                num_stars: actionCounts.num_of_stars,
                num_shares: actionCounts.num_of_shares,
            },
            activity,
            global_rank: global_rank ?? undefined,
        };

        return response;

    } catch (err) {
        console.error(err);
        throw err;
    }

};

export const get_minimal_profile = async (
    user_sub: string
): Promise<UltraMinimumProfile | null> => {
    const result = await db.query(
        `SELECT sub, profile_name, first_name, last_name, profile_img_url, badge, avatar
         FROM users
         WHERE sub = $1 AND status = 'active'`,
        [user_sub]
    );

    if (!result.rows[0]) return null;

    const row = result.rows[0];
    return {
        sub: row.sub,
        profile_name: row.profile_name,
        firstName: row.first_name,
        lastName: row.last_name,
        profile_img_url: row.profile_img_url,
        badge: row.badge,
        avatar: row.avatar,
    };
};

export const get_user_profile_name = async (user_sub: string): Promise<string> => {
    const result = await db.query(
        `SELECT profile_name FROM users WHERE sub = $1`,
        [user_sub]
    );
    return result.rows[0]?.profile_name ?? "Someone";
};

export const get_user_profile_image = async (user_sub: string): Promise<string | null> => {
    const result = await db.query(
        `SELECT profile_img_url FROM users WHERE sub = $1 AND status = 'active'`,
        [user_sub]
    );
    return result.rows[0]?.profile_img_url ?? null;
};

export const get_profile_for_share = async (user_sub: string) => {
    const result = await db.query(
        `SELECT sub, profile_name, first_name, last_name, profile_img_url, bio
         FROM users
         WHERE sub = $1 AND status = 'active'
         LIMIT 1`,
        [user_sub]
    );

    const row = result.rows[0];
    if (!row) return null;

    const counts = await getUserActionCounts(user_sub);

    return {
        sub: row.sub as string,
        profile_name: row.profile_name as string | null,
        firstName: row.first_name as string | null,
        lastName: row.last_name as string | null,
        profile_img_url: (row.profile_img_url ?? null) as string | null,
        bio: (row.bio ?? "") as string,
        num_of_likes: counts.num_of_likes,
        num_of_stars: counts.num_of_stars,
        num_of_cooks: counts.num_of_cooks,
    };
};

export const get_profile_preview = async (
    user_sub: string
): Promise<ProfilePreview | null> => {

    const userResult = await db.query(
        `SELECT sub, profile_name, first_name, last_name, profile_img_url
         FROM users
         WHERE sub = $1 AND status = 'active'
         LIMIT 1`,
        [user_sub]
    );


    const row = userResult.rows[0];
    if (!row) return null;

    const postsResult = await db.query(
        `SELECT id AS post_id, image_url, media_type
        FROM post
        WHERE user_sub = $1 AND status = 'active'
        ORDER BY created_at DESC
        LIMIT 3`,
        [user_sub]
    );

    const posts = postsResult.rows.map((p: any) => ({
        post_id: p.post_id as number,
        media_type: p.media_type as string,
        // photos use the image itself; videos use the poster the worker writes
        // (legacy videos have no poster, so thumbnail is null and the client shows a placeholder)
        thumbnail_url:
            p.media_type === "video"
                ? VIDEO_ORIGINAL_RE.test(p.image_url)
                    ? (p.image_url as string).replace(/original\.mp4$/, "poster.jpg")
                    : null
                : (p.image_url as string),
    }));


    return {
        sub: row.sub as string,
        profile_name: row.profile_name as string,
        firstName: row.first_name as string,
        lastName: (row.last_name ?? "") as string,
        profile_img_url: (row.profile_img_url ?? null) as string | null,
        posts,
    };
};