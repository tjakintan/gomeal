import fs from "fs";
import path from "path";
import sharp from "sharp";
import { spawn } from "child_process";
import db from "@/services/db";
import { VIDEO_ORIGINAL_RE } from "@/types/media.types";
import { getShareAvatar } from "../user/avatar";

export const SHARE_BASE =
    process.env.DEV?.toLowerCase() === 'true'
        ? "http://192.168.1.10:3000/share"
        : "https://gomeal.org/share";

const PUBLIC_HOSTS = new Set(["gomeal.org", "app.gomeal.org"]);

/**
 * Base for links that phones and crawlers load. Follows the domain the page was
 * opened on. The LAN address is only used when the page was opened through it.
 */
export const getShareBase = (hostname: string | undefined): string => {
    if (hostname && PUBLIC_HOSTS.has(hostname)) return `https://${hostname}/share`;
    if (hostname && hostname === new URL(SHARE_BASE).hostname) return SHARE_BASE;
    return "https://gomeal.org/share";
};

export const APPLE_APP_STORE_ID = process.env.APPLE_APP_STORE_ID;

export const share_html = fs.readFileSync(
    path.join(__dirname, "../../html/share.html"),
    "utf-8"
);

export const share_profile_html = fs.readFileSync(
    path.join(__dirname, "../../html/share-profile.html"),
    "utf-8"
);

export const escapeHtml = (value: string = "") =>
    value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

export const fetchBuf = async (url: string): Promise<Buffer> => {
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });

    if (!response.ok) {
        throw new Error(`Failed to fetch media: ${response.status}`);
    }

    return Buffer.from(await response.arrayBuffer());
};

const getVideoPosterUrl = (video_url: string): string | null =>
    VIDEO_ORIGINAL_RE.test(video_url)
        ? video_url.replace(/original\.mp4$/, "poster.jpg")
        : null;

const extractFrameWithFfmpeg = (url: string): Promise<Buffer> => {
    return new Promise((resolve, reject) => {
        const args = [
            "-hide_banner",
            "-loglevel", "error",
            "-ss", "1",
            "-i", url,
            "-map", "0:v:0",
            "-frames:v", "1",
            "-vf",
            "scale=1200:630:force_original_aspect_ratio=increase,crop=1200:630",
            "-f", "image2pipe",
            "-vcodec", "png",
            "pipe:1",
        ];

        const ffmpeg = spawn("ffmpeg", args, {
            stdio: ["ignore", "pipe", "pipe"],
        });

        const chunks: Buffer[] = [];
        let stderr = "";

        const timeout = setTimeout(() => {
            ffmpeg.kill("SIGKILL");
        }, 30_000);

        ffmpeg.stdout.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
        });

        ffmpeg.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });

        ffmpeg.on("error", (err) => {
            clearTimeout(timeout);
            reject(err);
        });

        ffmpeg.on("close", (code) => {
            clearTimeout(timeout);
            const output = Buffer.concat(chunks);

            if (code === 0 && output.length > 0) {
                resolve(output);
            } else {
                reject(new Error(`FFmpeg thumbnail failed: ${stderr}`));
            }
        });
    });
};

export const getVideoThumbnail = async (
    video_url: string
): Promise<Buffer> => {
    const poster_url = getVideoPosterUrl(video_url);

    if (poster_url) {
        try {
            const poster = await fetchBuf(poster_url);

            return await sharp(poster)
                .resize(1200, 630, { fit: "cover", position: "centre" })
                .png()
                .toBuffer();
        } catch {
            // Fall back to extracting a frame while the poster is unavailable.
        }
    }

    return extractFrameWithFfmpeg(video_url);
};

export const getShareThumbnail = async (
    image_url: string,
    media_type: string
): Promise<Buffer> => {
    if (media_type === "video") {
        return getVideoThumbnail(image_url);
    }

    return fetchBuf(image_url);
};

const getInitial = (profile_name: string): string =>
    escapeHtml((profile_name || "G").charAt(0).toUpperCase());

/** First picture that loads and decodes, cropped to size, or null if none do. */
const fetchFirst = async (
    urls: (string | null | undefined)[],
    width: number,
    height: number
): Promise<Buffer | null> => {
    for (const url of Array.from(new Set(urls))) {
        if (!url) continue;
        try {
            return await sharp(await fetchBuf(url))
                .resize(width, height, { fit: "cover", position: "centre" })
                .png()
                .toBuffer();
        } catch (err) {
            console.error("[share] picture failed", url, err);
        }
    }
    return null;
};

/** Background for a preview image. Falls back to solid blue, never throws. */
export const getOgBase = async (
    load: () => Promise<Buffer | null>,
    width: number,
    height: number
): Promise<Buffer> => {
    try {
        const picture = await load();
        if (picture) {
            return await sharp(picture)
                .resize(width, height, { fit: "cover", position: "centre" })
                .png()
                .toBuffer();
        }
    } catch (err) {
        console.error("[share] og background failed, using blue", err);
    }

    return sharp({
        create: { width, height, channels: 4, background: "#1295f9" },
    })
        .png()
        .toBuffer();
};

/** getShareAvatar, but a failed lookup means "no avatar" instead of a 500. */
const safeShareAvatar = async (
    user_sub: string | number | null | undefined,
    profile_img_url: string | null | undefined
) => {
    try {
        return await getShareAvatar(user_sub, profile_img_url);
    } catch (err) {
        console.error("[share] avatar lookup failed", user_sub, err);
        return profile_img_url;
    }
};

/** Who made the post. Needed to find their avatar. */
export const getPostAuthorSub = async (
    post_id: number
): Promise<string | null> => {
    try {
        const result = await db.query(
            `SELECT user_sub FROM post WHERE id = $1 LIMIT 1`,
            [post_id]
        );
        return result.rows[0]?.user_sub ?? null;
    } catch (err) {
        console.error("[share] post author lookup failed", post_id, err);
        return null;
    }
};

const getInitialCircle = (profile_name: string, size: number): Buffer =>
    Buffer.from(`
        <svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">
            <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#ffffff" />
            <text
                x="50%"
                y="53%"
                text-anchor="middle"
                dominant-baseline="middle"
                font-size="${size * 0.48}"
                font-weight="700"
                fill="#1295f9"
                font-family="sans-serif"
            >${getInitial(profile_name)}</text>
        </svg>
    `);

/** Round picture for the preview image: drawn avatar, then profile photo, then initial. */
export const getProfileCircle = async (
    profile_img_url: string | null | undefined,
    profile_name: string,
    size: number,
    user_sub?: string | number | null
): Promise<Buffer> => {
    const avatar_url = await safeShareAvatar(user_sub, profile_img_url);

    const picture =
        (await fetchFirst([avatar_url, profile_img_url], size, size)) ??
        getInitialCircle(profile_name, size);

    const mask = Buffer.from(`
        <svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">
            <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#ffffff" />
        </svg>
    `);

    return sharp(picture)
        .resize(size, size, { fit: "cover" })
        .composite([{ input: mask, blend: "dest-in" }])
        .png()
        .toBuffer();
};

/** The {{user_circle}} HTML for share.html and share-profile.html. */
export const getUserCircleHtml = async (
    profile_img_url: string | null | undefined,
    profile_name: string,
    user_sub?: string | number | null
): Promise<string> => {
    const url = await safeShareAvatar(user_sub, profile_img_url);

    return url
        ? `<img class="user-circle" src="${escapeHtml(url)}" alt="${escapeHtml(profile_name || "")}" />`
        : `<div class="user-circle fallback">${getInitial(profile_name)}</div>`;
};