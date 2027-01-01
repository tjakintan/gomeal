import { createHash, timingSafeEqual } from "crypto";
import db from "@/services/db";
import sendModerationEmail from "@/email/content-moderation";
import { sendToQueue } from "@/services/sqs";
import { send_push_notification_to_user_devices } from "@/services/push";
import { getIO } from "@/services/socket";
import { get_comment_count, remove_comment } from "@/routes/feed/comment";
import { getProfile } from "@/routes/user/getProfile";
import { create_system_notification } from "@/routes/user/notification";
import { ModerationEvent, RejectionNotice, Target, Violation } from "@/types/moderation.types";

export const APPROVED_POST_FILTER = `
    AND (
        SELECT m.status FROM content_moderation m
        WHERE m.content_type = 'recipe' AND m.post_id = p.id
        ORDER BY m.moderation_version DESC
        LIMIT 1
    ) = 'approved'
`;

/**
 * Records a moderation request and queues it for the worker.
 * Never throws: a moderation problem must not fail the user's upload or edit.
 */
export const requestModeration = async (target: Target): Promise<void> => {
    try {
        const queueUrl = process.env.MODERATION_QUEUE_URL;
        if (!queueUrl) throw new Error("MODERATION_QUEUE_URL is not set");

        // A row names one thing: a recipe its post, a comment its comment, and a
        // bio or website its user.
        const postId = target.type === "recipe" ? target.postId : null;
        const commentId = target.type === "comment" ? target.commentId : null;
        const contentId = postId ?? commentId ?? target.userSub;
        const rowUserSub = contentId === target.userSub ? target.userSub : null;
        const snapshot = JSON.stringify(target.snapshot);
        const hash = createHash("sha256").update(snapshot).digest("hex");

        const result = await db.query(
            `
            INSERT INTO content_moderation (
                content_type, post_id, comment_id, user_sub,
                content_snapshot, content_hash, moderation_version
            )
            SELECT $1::varchar, $2::int, $3::bigint, $4::varchar, $5::jsonb, $6::varchar,
                   COALESCE(MAX(moderation_version), 0) + 1
            FROM content_moderation
            WHERE content_type = $1::varchar
              AND post_id IS NOT DISTINCT FROM $2::int
              AND comment_id IS NOT DISTINCT FROM $3::bigint
              AND user_sub IS NOT DISTINCT FROM $4::varchar
            RETURNING id, moderation_version;
            `,
            [target.type, postId, commentId, rowUserSub, snapshot, hash]
        );

        const row = result.rows[0];
        const event: ModerationEvent = {
            content_type: target.type === "recipe" ? "post" : target.type,
            content_id: contentId,
            user_sub: target.userSub,
            moderation_id: Number(row.id),
            version: row.moderation_version,
        };

        await sendToQueue(queueUrl, event);
    } catch (err) {
        console.error("[moderation] failed to queue", target.type, err);
    }
};

const LABELS: Record<string, string> = {
    profanity: "profanity",
    "Unethical Acts": "abusive or hateful language",
    "Sexual Content or Sexual Acts": "sexual content",
    Violent: "violence or threats",
    sexual_content: "sexual content",
    graphic_violence: "graphic violence",
    hate_symbol: "hate symbols",
    self_harm: "self-harm",
    offensive_gesture: "offensive gestures",
    nudity: "nudity",
    minor_safety: "child safety",
    drugs: "drugs",
    weapons: "weapons",
    "Suicide & Self-Harm": "self-harm",
    "Non-violent Illegal Acts": "illegal activity",
    PII: "personal information",
    "Personally Identifiable Information": "personal information",
    "Copyright Violation": "copyright",
    "Politically Sensitive Topics": "sensitive political content",
    Jailbreak: "unsafe content",
};

const authorized = (header: string | undefined): boolean => {
    const key = process.env.MODERATION_API_KEY;
    if (!key || !header) return false;
    const given = Buffer.from(header);
    const expected = Buffer.from(`Bearer ${key}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
};

const describeViolations = (violations: Violation[]): string => {
    const names = violations
        .flatMap((v) => v.category.split(", "))
        .map((c) => LABELS[c] ?? c.replace(/_/g, " "));
    return [...new Set(names)].join(", ") || "a community guidelines violation";
};

/** Saves the in-app card and sends the push and email for a rejection, once. */
export const handleRejection = async (
    authorization: string | undefined,
    notice: Partial<RejectionNotice> | undefined
): Promise<{ status: number; body: object }> => {
    if (!authorized(authorization)) {
        return { status: 401, body: { error: "unauthorized_access" } };
    }

    const { moderation_id, violations } = notice ?? {};
    if (!Number.isInteger(moderation_id) || !Array.isArray(violations)) {
        return { status: 400, body: { error: "request_failed_missing_body" } };
    }

    try {
        // Claim the notification: only real rejections, only once.
        // The recipient comes from our database, not from the request.
        const claimed = await db.query(
            `
            UPDATE content_moderation m
            SET backend_notified_at = now()
            WHERE m.id = $1 AND m.status = 'rejected' AND m.backend_notified_at IS NULL
            RETURNING m.content_type, m.post_id, m.comment_id,
                COALESCE(
                    m.user_sub,
                    (SELECT user_sub FROM post WHERE id = m.post_id),
                    (SELECT user_sub FROM comments WHERE id = m.comment_id)
                ) AS user_sub;
            `,
            [moderation_id]
        );

        const row = claimed.rows[0];
        if (!row) return { status: 200, body: { sent: false } };

        // Remove a rejected bio or website, unless the user has already saved a newer one.
        if (row.content_type === "bio" || row.content_type === "website") {
            const column = row.content_type === "bio" ? "bio" : "website";
            await db.query(
                `
                UPDATE users u
                SET ${column} = NULL, updated_at = now()
                WHERE u.sub = $1
                AND NOT EXISTS (
                    SELECT 1 FROM content_moderation n
                    WHERE n.content_type = $2 AND n.user_sub = $1 AND n.id > $3
                );
                `,
                [row.user_sub, column, moderation_id]
            );
        }

        // Take a rejected comment down, along with its replies.
        if (row.content_type === "comment") {
            const removed = await remove_comment(Number(row.comment_id));

            if (removed) {
                getIO().emit(`comments_updated_post_${removed.post_id}`, {
                    comment_count: await get_comment_count(removed.post_id),
                    removed_comment_id: removed.comment_id,
                });
            }
        }

        const what = row.content_type === "recipe" ? "post" : row.content_type;
        const title = `Your ${what} was removed`;
        const reason = describeViolations(violations);
        const message = `It was flagged for ${reason}.`;

        // Saved first so the push badge count includes it. It never throws, so a
        // problem here can't stop the push or email.
        await create_system_notification(row.user_sub, "content_removed", {
            removed: {
                moderation_id: moderation_id as number,
                content: what,
                reason,
                post_id: row.post_id,
            },
        });

        const profile = await getProfile(row.user_sub);
        const email = profile?.profile?.email;

        const results = await Promise.allSettled([
            send_push_notification_to_user_devices({
                receiver_sub: row.user_sub,
                title,
                body: message,
                data: {
                    type: "moderation_rejected",
                    content_type: what,
                    post_id: row.post_id,
                },
            }),
            email
                ? sendModerationEmail({
                      toEmail: email,
                      what,
                      reason,
                  })
                : Promise.reject(new Error("user has no email")),
        ]);

        results.forEach((r) => {
            if (r.status === "rejected") console.error("[moderation] notify error", r.reason);
        });

        // If nothing went out, fail so the claim is released and the worker retries.
        if (results.every((r) => r.status === "rejected")) {
            throw new Error("push and email both failed");
        }

        return { status: 200, body: { sent: true } };
    } catch (err) {
        console.error("[moderation]", err);
        await db
            .query("UPDATE content_moderation SET backend_notified_at = NULL WHERE id = $1", [moderation_id])
            .catch(console.error);
        return { status: 500, body: { error: "failed_to_notify" } };
    }
};
