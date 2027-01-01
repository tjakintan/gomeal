
import { timingSafeEqual } from "crypto";
import db from "@/services/db";

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const VIDEO_KEY_RE =
    /\/([^/]+)\/posts\/videos\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/original\.mp4$/i;


const RUNG_RE = /^\d{3,4}p$/;
const STATUSES = ["processing", "ready", "failed"] as const;

type VideoStatus = typeof STATUSES[number];

type UpdateVideoStatusInput = {
    videoId: string;
    userSub: string;
    status: VideoStatus;
    renditions: string[];
    duration?: number | null;
};

export const getVideoId = (
    mediaUrl: string,
    userSub: string
): string | null => {
    const match = VIDEO_KEY_RE.exec(mediaUrl);

    if (!match || match[1] !== userSub) {
        return null;
    }

    return match[2];
};

const secretOk = (header: unknown): boolean => {
    const expected = process.env.INTERNAL_SECRET;

    if (!expected || typeof header !== "string") {
        return false;
    }

    const a = Buffer.from(header);
    const b = Buffer.from(expected);

    return a.length === b.length && timingSafeEqual(a, b);
};

const isValidVideoStatusInput = (
    data: any
): data is UpdateVideoStatusInput => {
    return (
        typeof data?.videoId === "string" &&
        UUID_RE.test(data.videoId) &&
        typeof data?.userSub === "string" &&
        data.userSub.length > 0 &&
        typeof data?.status === "string" &&
        STATUSES.includes(data.status) &&
        Array.isArray(data?.renditions) &&
        data.renditions.every(
            (r: unknown) => typeof r === "string" && RUNG_RE.test(r)
        )
    );
};

export const updateVideoStatus = async (
    internalSecret: unknown,
    data: unknown
): Promise<{ status: number; body: Record<string, unknown> }> => {
    if (!secretOk(internalSecret)) {
        return {
            status: 401,
            body: { error: "unauthorized" },
        };
    }

    if (!isValidVideoStatusInput(data)) {
        return {
            status: 400,
            body: { error: "invalid_payload" },
        };
    }

    const duration =
        typeof data.duration === "number" &&
        Number.isFinite(data.duration) &&
        data.duration > 0
            ? data.duration
            : null;

    try {
        await db.query(
            `INSERT INTO video (
                video_id,
                user_sub,
                status,
                renditions,
                duration,
                updated_at
            )
            VALUES ($1, $2, $3, $4::jsonb, $5, now())
            ON CONFLICT (video_id) DO UPDATE SET
                status = CASE
                    WHEN video.status = 'ready'
                    THEN 'ready'
                    ELSE EXCLUDED.status
                END,
                renditions = CASE
                    WHEN jsonb_array_length(EXCLUDED.renditions)
                        >= jsonb_array_length(video.renditions)
                    THEN EXCLUDED.renditions
                    ELSE video.renditions
                END,
                duration = COALESCE(EXCLUDED.duration, video.duration),
                updated_at = now()`,
            [
                data.videoId,
                data.userSub,
                data.status,
                JSON.stringify(data.renditions),
                duration,
            ]
        );

        return {
            status: 200,
            body: { ok: true },
        };
    } catch (err) {
        console.error("[video-status] db error", err);

        return {
            status: 500,
            body: { error: "db_error" },
        };
    }
};
