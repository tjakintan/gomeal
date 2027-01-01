import db from "@/services/db";
import { sendToQueue } from "@/services/sqs";

export const get_avatar_image = async (user_sub: unknown): Promise<string | null> => {
    if (!user_sub) return null;
    try {
        const r = await db.query(
            `SELECT avatar_img_url FROM users WHERE sub = $1`,
            [String(user_sub)]
        );
        return r.rows[0]?.avatar_img_url?.replace("/512.png", "/256.png") ?? null;
    } catch (err) {
        // A missing picture must not stop the message.
        console.error("[push] avatar lookup failed", err);
        return null;
    }
};
/**
 * Asks avatar-image-worker to redraw a user's avatar image.
 * Call it after the new avatar is saved. Never throws: a queue problem must not fail the edit.
 */
export const requestAvatarImage = async (userSub: string): Promise<void> => {
    try {
        const queueUrl = process.env.AVATAR_QUEUE_URL;
        if (!queueUrl) throw new Error("AVATAR_QUEUE_URL is not set");
        await sendToQueue(queueUrl, { user_sub: userSub });
    } catch (err) {
        console.error("[avatar] failed to queue", userSub, err);
    }
};

export const getShareAvatar = async (
    user_sub: unknown,
    profile_img_url?: string | null
): Promise<string | null> => {
    const avatar = await get_avatar_image(user_sub);
    return avatar?.replace("/256.png", "/512.png") ?? profile_img_url ?? null;
};
