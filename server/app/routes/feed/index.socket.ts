import { Server, Socket } from "socket.io";
import log_user_actions, { mapFeedActionToUserAction } from "../user/log";
import { get_post_by_id, setFeedActionCount } from "./actions";
import { create_notification } from "../user/notification";
import { get_post_user_sub, getFeedActionCounts } from "./actions";
import { ActionWeights } from "@/types/user.types";
import { count_comment_like_actors, count_post_notification_actors, send_push_notification_to_user_devices } from "../../services/push";
import { get_user_profile_name } from "../user/getProfile";
import { fetch_post_image_url } from "./feed";
import { comment_error, create_comment, get_comment_count, remove_comment, set_comment_like, set_comment_pin } from "./comment";
import { Comment, CreatedComment } from "@/types/comment.types";

const GROUPED_ACTIONS = {
    post_love: { type: "like", title: "Like",   emoji: "❤️", verb: "liked" },
    post_cook: { type: "cook", title: "Cooked", emoji: "🍳", verb: "cooked" },
    post_star: { type: "star", title: "Star",   emoji: "⭐️", verb: "starred" },
} as const;

const COMMENT_PUSH = {
    comment: { title: "New comment", body: "Hey, someone commented on your post" },
    reply:   { title: "New reply",   body: "Hey, someone replied to your comment" },
} as const;

const isId = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) > 0;

/**
 * Adds the in-app card and sends the push. create_notification returns null if
 * the receiver turned comments or replies off in their notification settings,
 * blocked the author, or is the author, and then nothing is sent.
 *
 * The push never quotes the comment: it hasn't been moderated yet.
 */
const notify_comment = async (
    io: Server,
    { comment, receiver_sub, action_type }: CreatedComment
): Promise<void> => {
    const notification = await create_notification({
        receiver_sub,
        actor_sub: comment.user.sub,
        action_type,
        post_id: comment.post_id,
        comment_id: comment.comment_id,
    });

    if (!notification) return;

    io.to(receiver_sub).emit("new-notification");

    const image_url = await fetch_post_image_url(comment.post_id);

    await send_push_notification_to_user_devices({
        receiver_sub,
        ...COMMENT_PUSH[action_type],
        image_url: image_url ?? undefined,
        collapse_key: `${action_type}_${comment.parent_comment_id ?? comment.post_id}`,
        data: {
            type: action_type,
            post_id: String(comment.post_id),
            comment_id: String(comment.comment_id),
            ...(comment.parent_comment_id
                ? { parent_comment_id: String(comment.parent_comment_id) }
                : {}),
        },
    });
};

/**
 * Like notify_comment, for someone who liked a comment. It is off with the likes setting.
 * Everyone who likes the same comment shares a card and a push.
 */
const notify_comment_like = async (io: Server, comment: Comment, actor_sub: string): Promise<void> => {
    const receiver_sub = comment.user.sub;

    const notification = await create_notification({
        receiver_sub,
        actor_sub,
        action_type: "comment_like",
        post_id: comment.post_id,
        comment_id: comment.comment_id,
    });

    if (!notification) return;

    io.to(receiver_sub).emit("new-notification");

    const [pf_name, image_url, actor_count] = await Promise.all([
        get_user_profile_name(actor_sub),
        fetch_post_image_url(comment.post_id),
        count_comment_like_actors(receiver_sub, comment.comment_id),
    ]);

    const others = actor_count - 1;
    const who = others > 0 ? `${pf_name} and ${others} other${others > 1 ? "s" : ""}` : pf_name;

    await send_push_notification_to_user_devices({
        receiver_sub,
        title: "❤️ Like",
        body: `${who} liked your comment`,
        image_url: image_url ?? undefined,
        collapse_key: `comment_like_${comment.comment_id}`,
        data: {
            type: "comment_like",
            post_id: String(comment.post_id),
            comment_id: String(comment.comment_id),
        },
    });
};

export function feed_sockets(io: Server) {

    io.on("connection", (socket: Socket) => {

        const user_sub = socket.data.user?.sub;

        socket.on("set-count", async (data, callback) => {

            const { post_id, action_type } = data;

            if (!post_id || !user_sub || !action_type) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {

                const before = await getFeedActionCounts(post_id);
                const counts = await setFeedActionCount(post_id, user_sub, action_type);
                const receiver_sub = await get_post_user_sub(post_id);
                
                callback?.({ counts });
                socket.broadcast.emit(`counts_updated_post_${post_id}`, { counts });

                const mappedAction = mapFeedActionToUserAction(action_type);

                if (mappedAction) {

                    let wasAdded = false;

                    if (action_type === "post_love") {
                        wasAdded = counts.post_love > before.post_love;
                    } else if (action_type === "post_cook") {
                        wasAdded = counts.post_cook > before.post_cook;
                    } else if (action_type === "post_star") {
                        wasAdded = counts.post_star > before.post_star;
                    } else if (action_type === "post_share") {
                        wasAdded = counts.post_share > before.post_share;
                    }

                    if (wasAdded) {

                        await log_user_actions({
                            user_sub,
                            action_type: mappedAction,
                            target_type: "POST",
                            target_id: post_id,
                            metadata: {
                                feed_action_type: action_type,
                                receiver_sub,
                            },
                            context: {
                                source: "feed_action",
                            },
                            action_weight: ActionWeights[mappedAction],
                        });

                    }
                }

                const cfg = GROUPED_ACTIONS[action_type as keyof typeof GROUPED_ACTIONS];

                if (receiver_sub && cfg && counts[action_type as keyof typeof counts] > before[action_type as keyof typeof before]) {

                    const notification = await create_notification({
                        receiver_sub, actor_sub: user_sub, action_type: cfg.type, post_id,
                    });

                    if (notification) {
                        io.to(receiver_sub).emit("new-notification");

                        const [pf_name, image_url, actor_count] = await Promise.all([
                            get_user_profile_name(user_sub),
                            fetch_post_image_url(post_id),
                            count_post_notification_actors(receiver_sub, cfg.type, post_id),
                        ]);

                        const others = actor_count - 1;
                        const who = others > 0
                            ? `${pf_name} and ${others} other${others > 1 ? "s" : ""}`
                            : pf_name;

                        await send_push_notification_to_user_devices({
                            receiver_sub,
                            title: `${cfg.emoji} ${cfg.title}`,
                            body: `${who} ${cfg.verb} your recipe`,
                            image_url: image_url ?? undefined,
                            collapse_key: `${cfg.type}_${post_id}`, 
                            data: { type: cfg.type, post_id: String(post_id) },
                        });
                    }
                }

            } catch {
                callback?.({ error: "failed_to_fetch_counts" });
            }
        });

        socket.on("mark-post-seen", async (data, callback) => {
            const post_id = Number(data?.post_id);

            if (!user_sub || !Number.isInteger(post_id) || post_id <= 0) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                // Only mark existing, active posts as seen.
                const post = await get_post_by_id(post_id);

                if (!post) {
                    return callback?.({ error: "post_not_found" });
                }

                const before = await getFeedActionCounts(post_id);

                // post_view uses INSERT ... ON CONFLICT DO NOTHING.
                const counts = await setFeedActionCount(
                    post_id,
                    user_sub,
                    "post_view"
                );

                callback?.({ success: true, counts });

                // Notify other clients only if this was a new view.
                if (counts.post_view > before.post_view) {
                    socket.broadcast.emit(`counts_updated_post_${post_id}`, {
                        counts,
                    });
                }
            } catch (err) {
                console.error("[mark-post-seen] Failed:", err);
                callback?.({ error: "failed_to_mark_post_seen" });
            }
        });

        // Others only get the new count, not the comment, because they may have
        // blocked its author. They load the comments through GET /feed/comments.
        socket.on("add-comment", async (data, callback) => {
            const { post_id, content, parent_comment_id } = data ?? {};

            if (
                !user_sub ||
                !isId(post_id) ||
                typeof content !== "string" ||
                (parent_comment_id != null && !isId(parent_comment_id))
            ) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            let created: CreatedComment;

            try {
                created = await create_comment({ post_id, user_sub, content, parent_comment_id });

                const comment_count = await get_comment_count(post_id);
                callback?.({ comment: created.comment, comment_count });
                socket.broadcast.emit(`comments_updated_post_${post_id}`, { comment_count });
            } catch (err) {
                const error = comment_error(err, "failed_to_add_comment");
                if (error === "failed_to_add_comment") console.error("[socket:add-comment]", err);
                return callback?.({ error });
            }

            // The comment is saved, so a problem here is not the author's.
            try {
                await notify_comment(io, created);
            } catch (err) {
                console.error("[socket:add-comment] notify failed", err);
            }
        });

        socket.on("delete-comment", async (data, callback) => {
            const comment_id = data?.comment_id;

            if (!user_sub || !isId(comment_id)) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const removed = await remove_comment(comment_id, user_sub);

                if (!removed) {
                    return callback?.({ error: "comment_not_found" });
                }

                const comment_count = await get_comment_count(removed.post_id);
                callback?.({ success: true, comment_count });
                socket.broadcast.emit(`comments_updated_post_${removed.post_id}`, {
                    comment_count,
                    removed_comment_id: comment_id,
                });
            } catch (err) {
                console.error("[socket:delete-comment]", err);
                callback?.({ error: "failed_to_delete_comment" });
            }
        });

        socket.on("like-comment", async (data, callback) => {
            const { comment_id, liked } = data ?? {};

            if (!user_sub || !isId(comment_id) || typeof liked !== "boolean") {
                return callback?.({ error: "request_failed_missing_body" });
            }

            let result: Awaited<ReturnType<typeof set_comment_like>>;

            try {
                result = await set_comment_like(comment_id, user_sub, liked);
                callback?.({ liked: result.comment.liked, like_count: result.comment.like_count });
            } catch (err) {
                const error = comment_error(err, "failed_to_like_comment");
                if (error === "failed_to_like_comment") console.error("[socket:like-comment]", err);
                return callback?.({ error });
            }

            // The like is saved, so a problem here is not the user's.
            try {
                if (result.added) await notify_comment_like(io, result.comment, user_sub);
            } catch (err) {
                console.error("[socket:like-comment] notify failed", err);
            }
        });

        socket.on("pin-comment", async (data, callback) => {
            const { comment_id, pinned } = data ?? {};

            if (!user_sub || !isId(comment_id) || typeof pinned !== "boolean") {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const { post_id, is_pinned } = await set_comment_pin(comment_id, user_sub, pinned);
                callback?.({ is_pinned });
                socket.broadcast.emit(`comments_updated_post_${post_id}`, {
                    comment_count: await get_comment_count(post_id),
                });
            } catch (err) {
                const error = comment_error(err, "failed_to_pin_comment");
                if (error === "failed_to_pin_comment") console.error("[socket:pin-comment]", err);
                callback?.({ error });
            }
        });

    });

}