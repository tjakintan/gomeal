import express from "express";
import sharp, { OverlayOptions } from "sharp";
import { get_post_by_id, getFeedActionCounts } from "../feed/actions";
import { get_profile_for_share, get_profile_preview } from "../user/getProfile";
import {
    APPLE_APP_STORE_ID,
    escapeHtml,
    fetchBuf,
    getOgBase,
    getPostAuthorSub,
    getProfileCircle,
    getShareBase,
    getShareThumbnail,
    getUserCircleHtml,
    getVideoThumbnail,
    share_html,
    share_profile_html,
} from "./share";

const share_router = express.Router();
const SUB_RE = /^[0-9]{1,100}$/;

const profileDisplayName = (p: any) =>
    `${p.firstName ?? ""} ${p.lastName ?? ""}`.trim() ||
    p.profile_name ||
    "GoMeal user";

// Profile share page
share_router.get("/share/u/:sub", async (req, res) => {
    try {
        const { sub } = req.params;
        if (!SUB_RE.test(sub)) return res.status(400).send("invalid_profile");

        const profile = await get_profile_for_share(sub);
        if (!profile) return res.status(404).send("profile_not_found");

        const name = profileDisplayName(profile);
        const handle = profile.profile_name ?? "";

        const user_circle = await getUserCircleHtml(
            profile.profile_img_url,
            handle || name,
            sub
        );

        const url = `${getShareBase(req.hostname)}/u/${sub}`;

        const html = share_profile_html
            .replaceAll("{{title}}", escapeHtml(`${handle} on GoMeal`))
            .replaceAll(
                "{{description}}",
                escapeHtml(profile.bio || "Join them on GoMeal")
            )
            .replaceAll("{{name}}", escapeHtml(name))
            .replaceAll("{{handle}}", escapeHtml(handle))
            .replaceAll("{{og_image}}", escapeHtml(`${url}/og.png?v=5`))
            .replaceAll("{{user_circle}}", user_circle)
            .replaceAll("{{likes}}", String(profile.num_of_likes ?? 0))
            .replaceAll("{{stars}}", String(profile.num_of_stars ?? 0))
            .replaceAll("{{cooks}}", String(profile.num_of_cooks ?? 0))
            .replaceAll("{{url}}", escapeHtml(url))
            .replaceAll("{{sub}}", escapeHtml(sub))
            .replaceAll(
                "{{app_store_id}}",
                escapeHtml(String(APPLE_APP_STORE_ID ?? ""))
            );

        res.set("Cache-Control", "public, max-age=300");
        return res.status(200).type("html").send(html);
    } catch (err) {
        console.error("[SHARE PROFILE ERROR]", err);
        return res.status(500).send("failed_to_generate_profile_page");
    }
});

// Profile OG image
share_router.get("/share/u/:sub/og.png", async (req, res) => {
    try {
        const { sub } = req.params;
        if (!SUB_RE.test(sub)) return res.status(400).send("invalid_profile");

        const profile = await get_profile_for_share(sub);
        if (!profile) return res.status(404).send("profile_not_found");

        const W = 900;
        const H = 630;
        const BAR = 140;
        const AVATAR = 90;
        const name = profileDisplayName(profile);

        const photo_url = profile.profile_img_url;
        const base = await getOgBase(
            async () => (photo_url ? fetchBuf(photo_url) : null),
            W,
            H
        );

        const bar = Buffer.from(`
            <svg width="${W}" height="${BAR}" xmlns="http://www.w3.org/2000/svg">
                <rect width="${W}" height="${BAR}" fill="#1295f9"/>
                <text x="40" y="58" font-size="34" font-weight="700" fill="#fff" font-family="sans-serif">${escapeHtml(name.slice(0, 28))}</text>
                <text x="40" y="105" font-size="26" font-weight="600" fill="#fff" font-family="sans-serif">❤️ ${profile.num_of_likes ?? 0}     ⭐ ${profile.num_of_stars ?? 0}     🍳 ${profile.num_of_cooks ?? 0}</text>
            </svg>
        `);

        const avatar = await getProfileCircle(
            profile.profile_img_url,
            profile.profile_name ?? name,
            AVATAR,
            sub
        );

        const png = await sharp(base)
            .composite([
                { input: bar, top: H - BAR, left: 0 },
                {
                    input: avatar,
                    top: H - BAR + (BAR - AVATAR) / 2,
                    left: W - AVATAR - 45,
                },
            ])
            .png()
            .toBuffer();

        return res
            .set({
                "Content-Type": "image/png",
                "Cache-Control": "public, max-age=3600",
            })
            .send(png);
    } catch (err) {
        console.error("[SHARE PROFILE OG ERROR]", err);
        return res.status(500).send("failed_to_generate_og_image");
    }
});

// JSON for the in-app profile card (public, same data as the share page)
share_router.get("/share/u/:sub/preview", async (req, res) => {
    try {
        const sub = String(req.params.sub);
        if (!SUB_RE.test(sub)) return res.status(400).json({ error: "invalid_profile" });

        const preview = await get_profile_preview(sub);
        if (!preview) return res.status(404).json({ error: "profile_not_found" });

        res.set("Cache-Control", "public, max-age=60");
        return res.status(200).json(preview);
    } catch (err) {
        console.error("[SHARE PROFILE PREVIEW ERROR]", err);
        return res.status(500).json({ error: "failed_to_fetch_profile_preview" });
    }
});

// Actual post share page
share_router.get("/share/:post_id", async (req, res) => {
    try {
        const post_id = Number(req.params.post_id);

        if (!Number.isInteger(post_id)) {
            return res.status(400).send("invalid_post_id");
        }

        const post = await get_post_by_id(post_id);
        if (!post) return res.status(404).send("post_not_found");

        const counts = await getFeedActionCounts(post_id);

        const user_circle = await getUserCircleHtml(
            post.profile_img_url,
            post.profile_name ?? "Someone",
            await getPostAuthorSub(post_id)
        );

        // Relative, so it always loads from the domain the page was opened on.
        const preview_image =
            post.media_type === "video"
                ? `/share/${post.post_id}/thumbnail.png`
                : post.image_url;

        const url = `${getShareBase(req.hostname)}/${post.post_id}`;
        const og_image = `${url}/og.png?v=5`;

        const html = share_html
            .replaceAll("{{title}}", escapeHtml(post.dish_name ?? "GoMeal"))
            .replaceAll(
                "{{description}}",
                escapeHtml(
                    `${post.description ?? ""} · by ${post.profile_name ?? "Someone"}`
                )
            )
            .replaceAll(
                "{{profile_name}}",
                escapeHtml(post.profile_name ?? "Someone")
            )
            .replaceAll("{{preview_image}}", escapeHtml(preview_image))
            .replaceAll("{{og_image}}", escapeHtml(og_image))
            .replaceAll("{{likes}}", String(counts.post_love))
            .replaceAll("{{cooks}}", String(counts.post_cook))
            .replaceAll("{{user_circle}}", user_circle)
            .replaceAll("{{url}}", escapeHtml(url))
            .replaceAll("{{post_id}}", String(post.post_id))
            .replaceAll(
                "{{app_store_id}}",
                escapeHtml(String(APPLE_APP_STORE_ID ?? ""))
            );

        res.set("Cache-Control", "public, max-age=300");
        return res.status(200).type("html").send(html);
    } catch (err) {
        console.error("[SHARE PAGE ERROR]", err);
        return res.status(500).send("failed_to_generate_share_page");
    }
});

// Post OG image
share_router.get("/share/:post_id/og.png", async (req, res) => {
    try {
        const post_id = Number(req.params.post_id);

        if (!Number.isInteger(post_id)) {
            return res.status(400).send("invalid_post_id");
        }

        const post = await get_post_by_id(post_id);
        if (!post) return res.status(404).send("post_not_found");

        const counts = await getFeedActionCounts(post_id);
        const W = 900;
        const H = 630;
        const BAR = 140;
        const AVATAR = 90;

        const base = await getOgBase(
            () => getShareThumbnail(post.image_url, post.media_type),
            W,
            H
        );

        const bar = Buffer.from(`
            <svg width="${W}" height="${BAR}" xmlns="http://www.w3.org/2000/svg">
                <rect width="${W}" height="${BAR}" fill="#1295f9"/>
                <text x="40" y="55" font-size="31" font-weight="600" fill="#ffffff" font-family="sans-serif">${escapeHtml((post.profile_name ?? "Someone").slice(0, 35))}</text>
                <text x="40" y="105" font-size="27" font-weight="600" fill="#ffffff" font-family="sans-serif">❤️ ${counts.post_love}     🍳 ${counts.post_cook}</text>
            </svg>
        `);

        const composites: OverlayOptions[] = [
            { input: bar, top: H - BAR, left: 0 },
        ];

        const avatar = await getProfileCircle(
            post.profile_img_url,
            post.profile_name ?? "Someone",
            AVATAR,
            await getPostAuthorSub(post_id)
        );

        composites.push({
            input: avatar,
            top: H - BAR + (BAR - AVATAR) / 2,
            left: W - AVATAR - 45,
        });

        if (post.media_type === "video") {
            const centerY = (H - BAR) / 2;

            const playButton = Buffer.from(`
                <svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
                    <circle
                        cx="${W / 2}"
                        cy="${centerY}"
                        r="58"
                        fill="#000000"
                        fill-opacity="0.55"
                    />
                    <path
                        transform="translate(${W / 2 - 36}, ${centerY - 36}) scale(0.28125)"
                        fill="#ffffff"
                        d="M240,128a15.74,15.74,0,0,1-7.6,13.51L88.32,229.65a16,16,0,0,1-16.2.3A15.86,15.86,0,0,1,64,216.13V39.87a15.86,15.86,0,0,1,8.12-13.82,16,16,0,0,1,16.2.3L232.4,114.49A15.74,15.74,0,0,1,240,128Z"
                    />
                </svg>
            `);

            composites.push({ input: playButton, top: 0, left: 0 });
        }

        const png = await sharp(base)
            .composite(composites)
            .png()
            .toBuffer();

        return res
            .set({
                "Content-Type": "image/png",
                "Cache-Control": "public, max-age=3600",
            })
            .send(png);
    } catch (err) {
        console.error("[SHARE OG IMAGE ERROR]", err);
        return res.status(500).send("failed_to_generate_og_image");
    }
});

// Video thumbnail for the share page
share_router.get("/share/:post_id/thumbnail.png", async (req, res) => {
    try {
        const post_id = Number(req.params.post_id);

        if (!Number.isInteger(post_id)) {
            return res.status(400).send("invalid_post_id");
        }

        const post = await get_post_by_id(post_id);
        if (!post) return res.status(404).send("post_not_found");

        if (post.media_type !== "video") {
            return res.status(400).send("post_is_not_a_video");
        }

        const thumbnail = await getVideoThumbnail(post.image_url);

        return res
            .set({
                "Content-Type": "image/png",
                "Cache-Control": "public, max-age=3600",
            })
            .send(thumbnail);
    } catch (err) {
        console.error("[SHARE THUMBNAIL ERROR]", err);
        return res.status(500).send("failed_to_generate_thumbnail");
    }
});

export default share_router;