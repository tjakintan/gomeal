import { Video, VideoStatus } from "@/types/media.types";

const ORIGINAL_RE = /original\.mp4$/;

export const buildVideoAsset = (
    media_url: string,
    status: VideoStatus | null | undefined,
    rungs: string[] | null | undefined
): Video | null => {

    // legacy video (no video_assets row) or not a worker-style key
    if (!status || !ORIGINAL_RE.test(media_url)) return null;

    const base = media_url.replace(ORIGINAL_RE, "");

    const renditions = (rungs ?? [])
        .slice()
        .sort((a, b) => parseInt(a) - parseInt(b))
        .map((quality) => ({
            quality,
            url: `${base}quality/${quality}.mp4`,
        }));

    return {
        status,
        renditions,
        // the worker writes the poster just before flipping to "ready"
        poster_url: status === "ready" ? `${base}poster.jpg` : null,
    };
};