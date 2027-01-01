import express from "express";
import { getProfile } from "./getProfile";
import { delete_post, restore_post } from "../feed/actions";
import { AuthenticatedRequest, authenticate } from "@/middleware/authenticate";

import { create_bug_report } from "./bug";
import { delete_account } from "./deleteUser";
import sendDeleteAccountEmail from "@/email/delete";
import { get_meal_plan, is_valid_plan_date, is_valid_plan_range } from "./meal_plan";

const user_router = express.Router();

user_router.get("/profile", authenticate, async (req: AuthenticatedRequest, res) => {
    const user_sub = req?.user?.sub;

    if (!user_sub) {
        return res.status(400).json({ error: "request_failed_missing_body" });
    }

    try {
        const profile = await getProfile(user_sub);
        res.status(200).json(profile);
    } catch (error) {
        res.status(500).json({ error: `failed_to_fetch_profile_${error}` });
    }
});

user_router.delete("/delete/:post_id", authenticate, async (req: AuthenticatedRequest, res) => {
    const user_sub = req?.user?.sub;
    const post_id = Number(req.params.post_id);

    if (!user_sub || !post_id) {
        return res.status(400).json({ error: "request_failed_missing_body" });
    }

    try {
        const deleted = await delete_post(post_id, user_sub);

        if (!deleted) {
            return res.status(404).json({ error: "post_not_found" });
        }

        res.status(200).json({ success: true });
    } catch (error) {
        res.status(500).json({ error: `failed_to_delete_post_${error}` });
    }
});

user_router.post("/restore/:post_id", authenticate, async (req: AuthenticatedRequest, res) => {
    const user_sub = req?.user?.sub;
    const post_id = Number(req.params.post_id);

    if (!user_sub || !post_id) {
        return res.status(400).json({ error: "request_failed_missing_body" });
    }

    try {
        const restored = await restore_post(post_id, user_sub);
        if (!restored) return res.status(404).json({ error: "post_not_restorable" });

        res.status(200).json({ success: true });
    } catch (error) {
        res.status(500).json({ error: `failed_to_restore_post_${error}` });
    }
});

user_router.post("/bug-reports", authenticate, async (req: AuthenticatedRequest, res) => {
    const user_sub = req?.user?.sub;
    const { section, message, image_url } = req.body ?? {};

    if (!user_sub || !section || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: "request_failed_missing_body" });
    }

    if (
        image_url !== undefined &&
        image_url !== null &&
        typeof image_url !== "string"
    ) {
        return res.status(400).json({ error: "invalid_bug_report_image" });
    }

    try {
        const is_ok = await create_bug_report(
            user_sub,
            String(section).slice(0, 100),
            message.trim(),
            image_url?.trim() || null
        );

        if (!is_ok) {
            return res.status(500).json({ error: "failed_to_create_bug_report" });
        }

        res.status(201).json({ success: true });
    } catch (error) {
        console.error("[bug-reports]", error);
        res.status(500).json({ error: "failed_to_create_bug_report" });
    }
});

user_router.delete("/delete-account", authenticate, async (req: AuthenticatedRequest, res) => {
    const user_sub = req?.user?.sub;

    if (!user_sub) {
        return res.status(400).json({ error: "request_failed_missing_body" });
    }

    try {
        const profile = await getProfile(user_sub);
        const deleted = await delete_account(user_sub);

        if (!deleted) {
            return res.status(404).json({ error: "user_not_found" });
        }

        if (profile?.profile?.email) {
            await sendDeleteAccountEmail(profile.profile.email);
        }

        res.status(200).json({ success: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "failed_to_delete_account" });
    }
});

// Planned days between two dates: /meal-plan?from=2026-12-28&to=2027-01-03
// Edits go through the sockets (see index.socket.ts), so all open devices stay in sync.
user_router.get("/meal-plan", authenticate, async (req: AuthenticatedRequest, res) => {
    const user_sub = req?.user?.sub;
    const { from, to } = req.query;

    if (!user_sub || !from || !to) {
        return res.status(400).json({ error: "request_failed_missing_body" });
    }

    if (!is_valid_plan_date(from) || !is_valid_plan_date(to) || !is_valid_plan_range(from, to)) {
        return res.status(400).json({ error: "invalid_date_range" });
    }

    try {
        const days = await get_meal_plan(user_sub, from, to);
        res.status(200).json({ days });
    } catch (error) {
        console.error("[meal-plan]", error);
        res.status(500).json({ error: "failed_to_get_meal_plan" });
    }
});

export default user_router;