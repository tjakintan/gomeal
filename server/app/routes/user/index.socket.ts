import { Server, Socket } from "socket.io";
import { report } from "./report";
import { delete_notification, get_notifications_page, mark_notifications_read } from "./notification";
import { get_leaderboard_rankings } from "./leaderboard";
import { get_missed_rewards, get_reward_user_action, mark_rewards_shown } from "./reward";
import { block_user, get_blocked_users, remove_blocked_user } from "./block";
import { get_direct_inbox, get_group_inbox } from "../messages/inbox";
import { _update_user_profile } from "./update";
import { delete_push_token, insert_push_token } from "../../services/push";
import { update_notification_settings } from "./notification_settings";
import { get_message_settings, MAX_SELECTED_USERS, update_message_settings } from "./message_settings";
import { MESSAGE_ACCESS } from "@/types/message_settings.types";
import { getUsers } from "./getUser";

import { get_streak_days, get_user_streak, set_streak_timezone } from "./streak";
import { requestModeration } from "../internal/moderation";
import { requestAvatarImage } from "./avatar";
import {
    delete_meal_plan_day,
    delete_meal_plan_slot,
    is_meal_type,
    is_valid_plan_date,
    is_valid_plan_note,
    update_meal_plan_day,
    update_meal_plan_slot,
} from "./meal_plan";

export function user_sockets(io: Server) {
    io.on("connection", (socket: Socket) => {
        const user_sub = socket.data.user?.sub;
        if (user_sub) socket.join(user_sub);

        socket.on("get-users", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const { cursor, limit } = data ?? {};

            if (
                cursor !== undefined &&
                cursor !== null &&
                (typeof cursor?.sub !== "string" || !cursor.sub)
            ) {
                return callback?.({ error: "invalid_cursor" });
            }

            if (limit !== undefined && typeof limit !== "number") {
                return callback?.({ error: "invalid_limit" });
            }

            try {
                const page = await getUsers({
                    cursor: cursor ?? null,
                    limit: limit ?? 30,
                });
                callback?.(page);
            } catch (err) {
                console.error("[socket:get-users]_failed", { user_sub, err });
                callback?.({ error: "failed_to_get_users" });
            }
        });

        socket.on("report", async (data, callback) => {
            const { target_id, target_type, reason, details } = data ?? {};

            if (!user_sub || !target_id || !target_type) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            if (!["post", "message", "user"].includes(target_type)) {
                return callback?.({ error: "invalid_report_target_type" });
            }

            try {
                const is_ok = await report(
                    user_sub,
                    target_type,
                    String(target_id),
                    reason,
                    details
                );

                callback?.({ success: true, report: is_ok });
                io.emit("report_created", {
                    target_id: String(target_id),
                    target_type,
                });
            } catch {
                callback?.({ error: "failed_to_report" });
            }
        });

        socket.on("block-user", async (data, callback) => {
            const { blocked_sub } = data ?? {};

            if (!user_sub || !blocked_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                await block_user(user_sub, String(blocked_sub));
                callback?.({ success: true });
                io.to(user_sub).emit("user-blocked", {
                    blocked_sub: String(blocked_sub),
                });
            } catch {
                callback?.({ error: "failed_to_block_user" });
            }
        });

        socket.on("get-blocked-users", async (_data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const blocked_users = await get_blocked_users(user_sub);
                callback?.({ blocked_users });
            } catch {
                callback?.({ error: "failed_to_get_blocked_users" });
            }
        });

        socket.on("remove-blocked-user", async (data, callback) => {
            const { blocked_sub } = data ?? {};

            if (!user_sub || !blocked_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                await remove_blocked_user(user_sub, String(blocked_sub));
                callback?.({ success: true });
                io.to(user_sub).emit("user-unblocked", {
                    blocked_sub: String(blocked_sub),
                });
            } catch {
                callback?.({ error: "failed_to_remove_blocked_user" });
            }
        });

        // Versions of the app from before groups can't show them, so they have to be asked for
        socket.on("get-inbox", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const [direct, groups] = await Promise.all([
                    get_direct_inbox(user_sub),
                    data?.groups === true ? get_group_inbox(user_sub) : [],
                ]);
                callback?.({ inbox: [...direct, ...groups] });
            } catch (err) {
                console.error("[socket:get-inbox]_failed", { user_sub, err });
                callback?.({ error: "failed_to_get_inbox" });
            }
        });

        socket.on("update-notification-settings", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const {
                likes, stars, messages, cook, comments, replies,
                cookingReminderTime, mealPlanReminderHours, timezone,
            } = data ?? {};

            if (likes !== undefined && typeof likes !== "boolean") {
                return callback?.({ error: "invalid_likes_setting" });
            }

            if (messages !== undefined && typeof messages !== "boolean") {
                return callback?.({ error: "invalid_messages_setting" });
            }

            if (cook !== undefined && typeof cook !== "boolean") {
                return callback?.({ error: "invalid_cook_setting" });
            }

            if (stars !== undefined && typeof stars !== "boolean") {
                return callback?.({ error: "invalid_stars_setting" });
            }

            if (comments !== undefined && typeof comments !== "boolean") {
                return callback?.({ error: "invalid_comments_setting" });
            }

            if (replies !== undefined && typeof replies !== "boolean") {
                return callback?.({ error: "invalid_replies_setting" });
            }

            if (
                cookingReminderTime !== undefined &&
                cookingReminderTime !== null &&
                typeof cookingReminderTime !== "string"
            ) {
                return callback?.({ error: "invalid_cooking_reminder_time" });
            }

            if (
                mealPlanReminderHours !== undefined &&
                mealPlanReminderHours !== null &&
                ![1, 2, 3, 4].includes(mealPlanReminderHours)
            ) {
                return callback?.({ error: "invalid_meal_plan_reminder_hours" });
            }

            if (timezone !== undefined && typeof timezone !== "string") {
                return callback?.({ error: "invalid_timezone" });
            }

            try {
                const settings = await update_notification_settings(user_sub, {
                    ...(likes !== undefined ? { likes } : {}),
                    ...(stars !== undefined ? { stars } : {}),
                    ...(messages !== undefined ? { messages } : {}),
                    ...(cook !== undefined ? { cook } : {}),
                    ...(comments !== undefined ? { comments } : {}),
                    ...(replies !== undefined ? { replies } : {}),
                    ...(cookingReminderTime !== undefined ? { cookingReminderTime } : {}),
                    ...(mealPlanReminderHours !== undefined ? { mealPlanReminderHours } : {}),
                    ...(timezone !== undefined ? { timezone } : {}),
                });

                callback?.({ settings });
            } catch (err) {
                console.error("Update notification settings error:", err);
                callback?.({ error: "failed_to_update_notification_settings" });
            }
        });

        socket.on("get-message-settings", async (_data, callback) => {
            if (!user_sub) return callback?.({ error: "request_failed_missing_body" });

            try {
                callback?.({ settings: await get_message_settings(user_sub) });
            } catch (err) {
                console.error("[socket:get-message-settings]_failed", { user_sub, err });
                callback?.({ error: "failed_to_get_message_settings" });
            }
        });

        socket.on("update-message-settings", async (data, callback) => {
            if (!user_sub) return callback?.({ error: "request_failed_missing_body" });

            const { messageAccess, groupAccess, messageUsers, groupUsers } = data ?? {};

            const validAccess = (value: unknown) =>
                value === undefined || (MESSAGE_ACCESS as readonly unknown[]).includes(value);

            const validUsers = (value: unknown) =>
                value === undefined || (
                    Array.isArray(value) &&
                    value.length <= MAX_SELECTED_USERS &&
                    value.every((sub) => typeof sub === "string" && sub.length > 0 && sub.length <= 100)
                );

            if (![messageAccess, groupAccess].every(validAccess)) {
                return callback?.({ error: "invalid_message_access" });
            }

            if (![messageUsers, groupUsers].every(validUsers)) {
                return callback?.({ error: "invalid_message_users" });
            }

            try {
                const settings = await update_message_settings(user_sub, {
                    messageAccess, groupAccess, messageUsers, groupUsers,
                });
                callback?.({ settings });
            } catch (err) {
                console.error("[socket:update-message-settings]_failed", { user_sub, err });
                callback?.({ error: "failed_to_update_message_settings" });
            }
        });

        socket.on("get-notifications", async (data, callback) => {
            if (!user_sub) return callback?.({ error: "request_failed_missing_body" });

            const { cursor, limit } = data ?? {};

            const CURSOR_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;

            if (cursor != null && (typeof cursor !== "string" || !CURSOR_RE.test(cursor))) {
                return callback?.({ error: "invalid_cursor" });
            }

            if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
                return callback?.({ error: "invalid_limit" });
            }

            try {
                const page = await get_notifications_page(
                    user_sub,
                    Math.min(limit ?? 20, 30),
                    cursor ?? null,
                );
                callback?.(page); // { notifications, nextCursor, hasMore }
            } catch {
                callback?.({ error: "failed_to_get_notifications" });
            }
        });

        socket.on("delete-notification", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const { action_type, post_id, conversation_id, moderation_id, comment_id } = data ?? {};
            const validTypes = [
                "message",
                "like",
                "cook",
                "trend",
                "recommendation",
                "star",
                "cooking_reminder",
                "streak_reminder",
                "missed_message",
                "leaderboard",
                "content_removed",
                "comment",
                "reply",
                "comment_like",
            ];

            // message + missed_message are identified by conversation,
            // content_removed by moderation id, comment, reply + comment_like by comment, the two reminders and
            // leaderboard are one-per-user (no id at all), everything else by post.
            const usesConversation =
                action_type === "message" || action_type === "missed_message";
            const usesModeration = action_type === "content_removed";
            const usesComment =
                action_type === "comment" || action_type === "reply" || action_type === "comment_like";
            const isSingleton =
                action_type === "cooking_reminder" ||
                action_type === "streak_reminder" ||
                action_type === "leaderboard";

            const isId = (value: unknown) =>
                Number.isInteger(value) && (value as number) > 0;

            const hasValidId = usesModeration
                ? isId(moderation_id)
                : usesComment
                ? isId(comment_id)
                : usesConversation
                ? isId(conversation_id)
                : isSingleton || isId(post_id);

            if (!validTypes.includes(action_type) || !hasValidId) {
                return callback?.({ error: "invalid_notification_data" });
            }

            try {
                const deleted = await delete_notification(
                    user_sub,
                    action_type,
                    post_id ?? null,
                    conversation_id ?? null,
                    moderation_id ?? null,
                    comment_id ?? null
                );

                callback?.({ success: deleted });
            } catch (error) {
                console.error("[socket:delete-notification]", error);
                callback?.({ error: "failed_to_delete_notification" });
            }
        });

        socket.on("mark-notifications-read", async (_data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                await mark_notifications_read(user_sub);
                callback?.({ success: true });
            } catch {
                callback?.({ error: "failed_to_mark_read" });
            }
        });

        socket.on("register-push-token", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const { token, platform, device_id, native_token } = data ?? {};

            if (!token) {
                return callback?.({ error: "missing_push_token" });
            }

            if (platform && !["ios", "android", "web"].includes(platform)) {
                return callback?.({ error: "invalid_platform" });
            }

            try {
                await insert_push_token(
                    user_sub,
                    token,
                    platform,
                    device_id ?? null,
                    native_token ?? null
                );
                callback?.({ success: true });
            } catch (err) {
                console.error("Register push token error:", err);
                callback?.({ error: "failed_to_register_push_token" });
            }
        });

        socket.on("delete-push-token", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const { token } = data ?? {};

            if (!token) {
                return callback?.({ error: "missing_push_token" });
            }

            try {
                await delete_push_token(user_sub, token);
                callback?.({ success: true });
            } catch (err) {
                console.error("Delete push token error:", err);
                callback?.({ error: "failed_to_delete_push_token" });
            }
        });

        socket.on("reward-action", async (data, callback) => {
            const { action } = data;

            if (!user_sub || !action) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const reward = await get_reward_user_action(user_sub, action);
                if (!reward) return callback?.({ error: "failed_to_get_reward" });

                callback?.({ reward });
                io.emit("leaderboard-updated");
            } catch {
                callback?.({ error: "failed_to_get_reward" });
            }
        });

        // Reward banners and streak popups from while the app was closed
        socket.on("get-missed-rewards", async (_data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                callback?.(await get_missed_rewards(user_sub));
            } catch (err) {
                console.error("[socket:get-missed-rewards]_failed", { user_sub, err });
                callback?.({ error: "failed_to_get_missed_rewards" });
            }
        });

        socket.on("missed-rewards-shown", async (data, callback) => {
            const { post_ids } = data ?? {};

            if (!user_sub || !Array.isArray(post_ids) || !post_ids.every(Number.isInteger)) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                await mark_rewards_shown(user_sub, post_ids);
                callback?.({ success: true });
            } catch (err) {
                console.error("[socket:missed-rewards-shown]_failed", { user_sub, err });
                callback?.({ error: "failed_to_mark_rewards_shown" });
            }
        });

        socket.on("get-leaderboard", async (data, callback) => {
            const { limit = 10, cursor = 0 } = data ?? {};

            try {
                const page = await get_leaderboard_rankings(limit, cursor);

                if (!page) {
                    return callback?.({ error: "failed_to_get_leaderboard" });
                }

                return callback?.({
                    rankings: page.rankings,
                    nextCursor: cursor + page.rankings.length,
                    hasMore: page.hasMore,
                });
            } catch {
                callback?.({ error: "failed_to_get_leaderboard" });
            }
        });

        socket.on("update-profile", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const profile = await _update_user_profile(user_sub, data ?? {});

                if (!profile) {
                    return callback?.({ error: "user_not_found" });
                }

                callback?.({ success: true, profile });
                io.to(user_sub).emit("profile-updated", profile);

                // Redraw the avatar images in the background
                if (data?.avatar) {
                    void requestAvatarImage(user_sub);
                }

                if (typeof data?.bio === "string" && data.bio.trim()) {
                    void requestModeration({
                        type: "bio",
                        userSub: user_sub,
                        snapshot: { bio: data.bio },
                    });
                }

                if (typeof data?.website === "string" && data.website.trim()) {
                    void requestModeration({
                        type: "website",
                        userSub: user_sub,
                        snapshot: { website: data.website },
                    });
                }
            } catch (error) {
                console.error("[socket:update-profile]", error);
                callback?.({ error: "failed_to_update_user_profile" });
            }
        });

        socket.on("get-streak", async (_data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const { streak, completed_today, pending_today } = await get_user_streak(user_sub);
                callback?.({ streak, completed_today, pending_today });
            } catch (err) {
                console.error("[socket:get-streak]_failed", { user_sub, err });
                callback?.({ error: "failed_to_get_streak" });
            }
        });

        socket.on("get-streak-days", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const { limit } = data ?? {};

            if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
                return callback?.({ error: "invalid_limit" });
            }

            try {
                const days = await get_streak_days(user_sub, limit ?? 30);
                callback?.({ days });
            } catch (err) {
                console.error("[socket:get-streak-days]_failed", { user_sub, err });
                callback?.({ error: "failed_to_get_streak_days" });
            }
        });

        socket.on("set-streak-timezone", async (data, callback) => {
            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const { timezone } = data ?? {};

            if (typeof timezone !== "string" || !timezone) {
                return callback?.({ error: "invalid_timezone" });
            }

            try {
                const ok = await set_streak_timezone(user_sub, timezone);
                if (!ok) return callback?.({ error: "invalid_timezone" });

                callback?.({ success: true });
            } catch (err) {
                console.error("[socket:set-streak-timezone]_failed", { user_sub, err });
                callback?.({ error: "failed_to_set_streak_timezone" });
            }
        });

        // Meal plan edits. Each one answers with the whole day and sends it to the
        // user's other devices as "meal-plan-updated" ({ date, day }, day null = removed).
        socket.on("update-meal-plan-day", async (data, callback) => {
            const { date, note } = data ?? {};

            if (!user_sub || !date || note === undefined) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            if (!is_valid_plan_date(date)) {
                return callback?.({ error: "invalid_date" });
            }

            if (!is_valid_plan_note(note)) {
                return callback?.({ error: "invalid_note" });
            }

            try {
                const day = await update_meal_plan_day(user_sub, date, note);
                callback?.({ success: true, day });
                socket.to(user_sub).emit("meal-plan-updated", { date, day });
            } catch (err) {
                console.error("[socket:update-meal-plan-day]_failed", { user_sub, err });
                callback?.({ error: "failed_to_update_meal_plan_day" });
            }
        });

        // Left out = unchanged, null = cleared: { note?, post_id?, cart_id? }
        socket.on("update-meal-plan-slot", async (data, callback) => {
            const { date, meal_type, note, post_id, cart_id } = data ?? {};

            if (!user_sub || !date || !meal_type) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            if (!is_valid_plan_date(date)) {
                return callback?.({ error: "invalid_date" });
            }

            if (!is_meal_type(meal_type)) {
                return callback?.({ error: "invalid_meal_type" });
            }

            if (note === undefined && post_id === undefined && cart_id === undefined) {
                return callback?.({ error: "nothing_to_update" });
            }

            if (note !== undefined && !is_valid_plan_note(note)) {
                return callback?.({ error: "invalid_note" });
            }

            const isId = (value: unknown) =>
                value == null || (Number.isSafeInteger(value) && (value as number) > 0);

            if (!isId(post_id)) return callback?.({ error: "invalid_post_id" });
            if (!isId(cart_id)) return callback?.({ error: "invalid_cart_id" });

            try {
                const day = await update_meal_plan_slot(user_sub, date, meal_type, {
                    note,
                    post_id,
                    cart_id,
                });
                callback?.({ success: true, day });
                socket.to(user_sub).emit("meal-plan-updated", { date, day });
            } catch (err: any) {
                if (["post_not_found", "cart_not_found"].includes(err?.message)) {
                    return callback?.({ error: err.message });
                }

                console.error("[socket:update-meal-plan-slot]_failed", { user_sub, err });
                callback?.({ error: "failed_to_update_meal_plan_slot" });
            }
        });

        socket.on("delete-meal-plan-slot", async (data, callback) => {
            const { date, meal_type } = data ?? {};

            if (!user_sub || !date || !meal_type) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            if (!is_valid_plan_date(date)) {
                return callback?.({ error: "invalid_date" });
            }

            if (!is_meal_type(meal_type)) {
                return callback?.({ error: "invalid_meal_type" });
            }

            try {
                const day = await delete_meal_plan_slot(user_sub, date, meal_type);
                if (!day) return callback?.({ error: "meal_plan_slot_not_found" });

                callback?.({ success: true, day });
                socket.to(user_sub).emit("meal-plan-updated", { date, day });
            } catch (err) {
                console.error("[socket:delete-meal-plan-slot]_failed", { user_sub, err });
                callback?.({ error: "failed_to_delete_meal_plan_slot" });
            }
        });

        socket.on("delete-meal-plan-day", async (data, callback) => {
            const { date } = data ?? {};

            if (!user_sub || !date) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            if (!is_valid_plan_date(date)) {
                return callback?.({ error: "invalid_date" });
            }

            try {
                const deleted = await delete_meal_plan_day(user_sub, date);
                if (!deleted) return callback?.({ error: "meal_plan_day_not_found" });

                callback?.({ success: true });
                socket.to(user_sub).emit("meal-plan-updated", { date, day: null });
            } catch (err) {
                console.error("[socket:delete-meal-plan-day]_failed", { user_sub, err });
                callback?.({ error: "failed_to_delete_meal_plan_day" });
            }
        });
    });
}
