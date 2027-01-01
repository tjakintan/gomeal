import { Server, Socket } from "socket.io";
import {
    delete_direct_conversation,
    get_conversation_other_user_sub
} from "./conversation";
import {
    getDirectMessagesFromPostId,
    getDirectMessagesFromConversationId,
    getDirectMessagesFromReceiverSub
} from "../feed/feedMessages";
import {
    delete_message_for_user,
    insert_message,
    insert_messages_transactionally,
    mark_message_read,
    search_group_messages,
    search_messages
} from "./messages";
import {
    get_conversation_access,
    get_other_member_subs,
    KNOWN_ERRORS,
    mark_group_read
} from "./group";
import { deliver_messages } from "./deliver";
import { MessageType } from "@/types/messages.types";

/** The code of an error the app shows something for, or `fallback`. */
const error_code = (err: unknown, fallback: string): string =>
    err instanceof Error && KNOWN_ERRORS.has(err.message) ? err.message : fallback;

export function message_sockets(io: Server) {

    io.on("connection", (socket: Socket) => {

        const user_sub = socket.data.user?.sub;

        if (user_sub) {
            socket.join(user_sub);
        }

        socket.data.appState = "background"; 

        socket.on("app-state", (data, callback) => {
            const state = data?.state;
            if (["active", "inactive", "background"].includes(state)) {
                socket.data.appState = state;
            }
            callback?.({ success: true });
        });

        socket.on("get-messages", async (data, callback) => {
            const {
                post_id,
                conversation_id,
                receiver_sub,
                cursor = null,
                limit = 30,
                anchor_id = null
            } = data ?? {};

            if (
                !user_sub ||
                (!post_id && !conversation_id && !receiver_sub)
            ) {
                return callback?.({
                    error: "request_failed_missing_body",
                });
            }

            if (anchor_id !== null && (!Number.isSafeInteger(Number(anchor_id)) || Number(anchor_id) <= 0)) {
                return callback?.({ error: "invalid_anchor" });
            }

            const pageLimit = Number(limit);

            if (
                !Number.isInteger(pageLimit) ||
                pageLimit < 1 ||
                pageLimit > 100
            ) {
                return callback?.({
                    error: "invalid_pagination",
                });
            }

            if (
                cursor !== null &&
                (
                    typeof cursor !== "object" ||
                    typeof cursor.sent_at !== "string" ||
                    !Number.isFinite(Date.parse(cursor.sent_at)) ||
                    !/^\d+$/.test(String(cursor.id)) ||
                    !Number.isSafeInteger(Number(cursor.id)) ||
                    Number(cursor.id) <= 0
                )
            ) {
                return callback?.({
                    error: "invalid_cursor",
                });
            }

            try {

                const pagination = {
                    cursor,
                    limit: pageLimit,
                    anchor_id: anchor_id !== null ? Number(anchor_id) : null,
                };

                const convo = post_id
                    ? await getDirectMessagesFromPostId(
                        user_sub,
                        Number(post_id),
                        pagination,
                    )
                    : conversation_id
                    ? await getDirectMessagesFromConversationId(
                        user_sub,
                        Number(conversation_id),
                        pagination,
                    )
                    : await getDirectMessagesFromReceiverSub(
                        user_sub,
                        receiver_sub,
                        pagination,
                    );

                callback?.({ convo });
            } catch (err) {
                console.error("[socket:get-messages]_failed", {
                    user_sub,
                    post_id,
                    conversation_id,
                    receiver_sub,
                    cursor,
                    err,
                });

                callback?.({
                    error: error_code(err, "failed_to_get_convo"),
                });
            }
        });

        socket.on("delete-message", async (data, callback) => {
            const {
                message_id,
                conversation_id,
            } = data;

            if (
                !user_sub ||
                !message_id ||
                !conversation_id
            ) {
                return callback?.({
                    success: false,
                    error: "request_failed_missing_body",
                });
            }

            try {
                const deleted =
                    await delete_message_for_user(
                        message_id,
                        conversation_id,
                        user_sub
                    );

                if (!deleted) {
                    return callback?.({
                        success: false,
                        error: "message_not_deleted",
                    });
                }

                callback?.({
                    success: true,
                });

                const other_user_sub =
                    await get_conversation_other_user_sub(
                        conversation_id,
                        user_sub
                    );

                io.to(user_sub).emit(
                    "message-deleted",
                    {
                        message_id,
                        conversation_id,
                    }
                );

                if (other_user_sub) {
                    io.to(other_user_sub).emit(
                        "message-deleted",
                        {
                            message_id,
                            conversation_id,
                        }
                    );

                    io.to(other_user_sub).emit(
                        "inbox-updated",
                        {
                            conversation_id,
                        }
                    );
                }

            } catch (err) {
                console.error(
                    "[socket:delete-message]_failed",
                    err
                );

                callback?.({
                    success: false,
                    error: "failed_to_delete_message",
                });
            }
        });

        socket.on("send-message", async (data, callback) => {

            const {
                conversation_id,
                content,
                message_type = "text",
                media_group_id = null,
                file_name = null,
                file_size = null,
                duration_ms = null,
                waveform = null,
                reply_to_id = null,
            } = data;

            if (
                !user_sub ||
                !conversation_id ||
                !content
            ) {
                return callback?.({
                    error: "request_failed_missing_body",
                });
            }

            /*
            * Voice-specific validation (metadata is optional)
            */
            if (message_type === "voice") {

                if (
                    duration_ms !== null &&
                    (typeof duration_ms !== "number" || !Number.isFinite(duration_ms))
                ) {
                    return callback?.({
                        error: "invalid_voice_metadata",
                    });
                }

                if (
                    waveform !== null &&
                    (!Array.isArray(waveform) ||
                        waveform.length > 64 ||
                        waveform.some((v) => typeof v !== "number"))
                ) {
                    return callback?.({
                        error: "invalid_voice_metadata",
                    });
                }
            }

            const validMessageTypes: MessageType[] = [
                "text",
                "gif",
                "image",
                "video",
                "voice",
                "file",
                "link",
            ];

            if (!validMessageTypes.includes(message_type)) {
                return callback?.({
                    error: "invalid_message_type",
                });
            }

            /*
            * File-specific validation
            */
            if (message_type === "file") {

                if (
                    !file_name ||
                    typeof file_name !== "string" ||
                    typeof file_size !== "number"
                ) {
                    return callback?.({
                        error: "invalid_file_metadata",
                    });
                }
            }

            try {

                const message = await insert_message(
                    user_sub,
                    Number(conversation_id),
                    content,
                    message_type,
                    media_group_id,
                    file_name,
                    file_size,
                    duration_ms,
                    waveform,
                    reply_to_id ? Number(reply_to_id) : null
                );

                callback?.({
                    message,
                });

                await deliver_messages(io, user_sub, Number(conversation_id), [message]);

            } catch (err) {

                console.error(
                    "[socket:send-message]_failed",
                    {
                        user_sub,
                        conversation_id,
                        message_type,
                        media_group_id,
                        file_name,
                        file_size,
                        err,
                    }
                );

                callback?.({
                    error: error_code(err, "failed_to_send_message"),
                });
            }
        });

        socket.on("send-messages", async (data, callback) => {
            const { conversation_id, messages } = data ?? {};

            if (
                !user_sub ||
                !Number.isInteger(Number(conversation_id)) ||
                Number(conversation_id) <= 0 ||
                !Array.isArray(messages) ||
                messages.length === 0 ||
                messages.length > 20
            ) {
                return callback?.({
                    error: "request_failed_missing_body",
                });
            }

            const conversationId = Number(conversation_id);

            const validMessageTypes: MessageType[] = [
                "text",
                "gif",
                "image",
                "video",
                "voice",
                "file",
            ];

            try {
                /*
                * Validate every message before inserting any messages.
                */
                for (const item of messages) {
                    if (
                        !item ||
                        typeof item.content !== "string" ||
                        !item.content.trim() ||
                        !validMessageTypes.includes(item.message_type ?? "text")
                    ) {
                        return callback?.({
                            error: "invalid_message",
                        });
                    }

                    if (item.message_type === "voice") {
                        if (
                            item.duration_ms != null &&
                            (
                                typeof item.duration_ms !== "number" ||
                                !Number.isFinite(item.duration_ms)
                            )
                        ) {
                            return callback?.({
                                error: "invalid_voice_metadata",
                            });
                        }

                        if (
                            item.waveform != null &&
                            (
                                !Array.isArray(item.waveform) ||
                                item.waveform.length > 64 ||
                                item.waveform.some(
                                    (value: unknown) =>
                                        typeof value !== "number" ||
                                        !Number.isFinite(value)
                                )
                            )
                        ) {
                            return callback?.({
                                error: "invalid_voice_metadata",
                            });
                        }
                    }

                    if (
                        item.message_type === "file" &&
                        (
                            typeof item.file_name !== "string" ||
                            !item.file_name ||
                            typeof item.file_size !== "number" ||
                            !Number.isFinite(item.file_size) ||
                            item.file_size < 0
                        )
                    ) {
                        return callback?.({
                            error: "invalid_file_metadata",
                        });
                    }

                    if (
                        item.reply_to_id != null &&
                        (
                            !Number.isInteger(Number(item.reply_to_id)) ||
                            Number(item.reply_to_id) <= 0
                        )
                    ) {
                        return callback?.({
                            error: "invalid_reply_to_id",
                        });
                    }
                }

                /*
                * Insert every message before dispatching any notification.
                */
                const insertedMessages = await insert_messages_transactionally(
                    user_sub,
                    conversationId,
                    messages.map((item: any) => ({
                        content: item.content,
                        message_type: item.message_type ?? "text",
                        media_group_id: item.media_group_id ?? null,
                        file_name: item.file_name ?? null,
                        file_size: item.file_size ?? null,
                        duration_ms: item.duration_ms ?? null,
                        waveform: item.waveform ?? null,
                        reply_to_id: item.reply_to_id != null
                            ? Number(item.reply_to_id)
                            : null,
                    })),
                );

                /*
                * Acknowledge the batch after all inserts succeed.
                */
                callback?.({
                    messages: insertedMessages,
                });

                await deliver_messages(io, user_sub, conversationId, insertedMessages);
            } catch (err) {
                console.error(
                    "[socket:send-message-batch]_failed",
                    {
                        user_sub,
                        conversation_id,
                        message_count: messages.length,
                        err,
                    },
                );

                callback?.({
                    error: error_code(err, "failed_to_send_message_batch"),
                });
            }
        });

        socket.on("read-message", async (data, callback) => {
                    
            const { conversation_id } = data;

            if (!user_sub || !conversation_id) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const access = await get_conversation_access(Number(conversation_id), user_sub);

                if (access?.type === "group") {
                    const last_read_message_id = await mark_group_read(Number(conversation_id), user_sub);
                    callback?.({ success: true });
                    if (last_read_message_id === null) return;

                    io.to(user_sub).emit("inbox-updated", { conversation_id });

                    // No inbox-updated for the others: with many people in a group,
                    // everyone who reads would have everyone load their whole inbox
                    const others = await get_other_member_subs(Number(conversation_id), user_sub);
                    if (others.length > 0) {
                        io.to(others).emit(`messages-read-${conversation_id}`, {
                            conversation_id,
                            reader_sub: user_sub,
                            last_read_message_id,
                        });
                    }
                    return;
                }

                await mark_message_read(conversation_id, user_sub);

                callback?.({ success: true });

                const other_user_sub = await get_conversation_other_user_sub(
                    conversation_id,
                    user_sub
                );

                io.to(user_sub).emit("inbox-updated", { conversation_id });

                if (other_user_sub) {
                    io.to(other_user_sub).emit(`messages-read-${conversation_id}`, {
                        conversation_id,
                        reader_sub: user_sub,
                    });

                    io.to(other_user_sub).emit("inbox-updated", { conversation_id });
                }
            } catch {
                callback?.({ error: "failed_to_mark_as_read" });
            }
        });
        
        socket.on("typing-start", async (data) => {
            const { conversation_id } = data ?? {};
            if (!user_sub || !conversation_id) return;

            try {
                const others = await get_other_member_subs(Number(conversation_id), user_sub);
                // to([]) is everyone who is connected
                if (others.length > 0) {
                    io.to(others).emit(`typing-start_${conversation_id}`, { user_sub });
                }
            } catch (err) {
                console.error("[socket:typing-start]_failed", { user_sub, conversation_id, err });
            }
        });

        socket.on("typing-stop", async (data) => {
            const { conversation_id } = data ?? {};
            if (!user_sub || !conversation_id) return;

            try {
                const others = await get_other_member_subs(Number(conversation_id), user_sub);
                // to([]) is everyone who is connected
                if (others.length > 0) {
                    io.to(others).emit(`typing-stop_${conversation_id}`, { user_sub });
                }
            } catch (err) {
                console.error("[socket:typing-stop]_failed", { user_sub, conversation_id, err });
            }
        });

        // convo 
        socket.on("delete-conversation", async (data, callback) => {

            const { conversation_id } = data;

            if (!user_sub || !conversation_id) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            try {
                const other_user_sub = await delete_direct_conversation(conversation_id, user_sub);

                callback?.({ success: true });

                io.to(user_sub).emit("conversation-deleted", { conversation_id });

                if (other_user_sub) {
                    io.to(other_user_sub).emit("conversation-deleted", { conversation_id });
                    io.to(other_user_sub).emit("inbox-updated", { conversation_id });
                }

            } catch (err) {
                console.error("[socket:delete-conversation]_failed", {
                    user_sub,
                    conversation_id,
                    err,
                });
                callback?.({ error: "failed_to_delete_conversation" });
            }
        });

        socket.on("search-messages", async (data, callback) => {
            const query = typeof data?.query === "string" ? data.query : "";

            if (!user_sub || query.trim().length < 3 || query.length > 100) {
                return callback?.({ results: [] });
            }

            try {
                const [direct, groups] = await Promise.all([
                    search_messages(user_sub, query),
                    data?.groups === true ? search_group_messages(user_sub, query) : [],
                ]);
                const results = [...direct, ...groups].sort(
                    (a, b) => new Date(b.sent_at).getTime() - new Date(a.sent_at).getTime()
                );
                callback?.({ results });
            } catch (err) {
                console.error("[socket:search-messages]_failed", { user_sub, err });
                callback?.({ error: "failed_to_search_messages" });
            }
        });

    });

}