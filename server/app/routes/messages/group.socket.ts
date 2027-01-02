import { Server, Socket } from "socket.io";
import { is_user_blocked } from "../user/block";
import { can_message_user, get_addable_users } from "../user/message_settings";
import { get_post_user_sub } from "../feed/actions";
import { get_user_profile_name } from "../user/getProfile";
import { deliver_update, push_added_to_group } from "./deliver";
import {
    add_group_members,
    create_group,
    get_conversation_access,
    get_conversation_details,
    get_conversation_media,
    get_other_member_subs,
    KNOWN_ERRORS,
    leave_group,
    MAX_GROUP_MEMBERS,
    MAX_GROUP_NAME,
    MAX_NICKNAME,
    MUTE_HOURS,
    remove_group_member,
    search_conversation,
    set_conversation_muted,
    set_nickname,
    update_group,
} from "./group";

type Callback = ((response: Record<string, unknown>) => void) | undefined;

/** Thrown for input that is not right. Its message goes to the app. */
class InvalidInput extends Error {}

const invalid = (): never => { throw new InvalidInput("request_failed_missing_body"); };

const read_id = (value: unknown): number => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : invalid();
};

const read_sub = (value: unknown): string =>
    typeof value === "string" && value.length > 0 && value.length <= 100 ? value : invalid();

const read_subs = (value: unknown): string[] =>
    Array.isArray(value) && value.length > 0 && value.length <= MAX_GROUP_MEMBERS
        ? value.map(read_sub)
        : invalid();

/** Trimmed, and null when there is nothing in it. */
const read_text = (value: unknown, max: number): string | null => {
    if (value == null) return null;
    if (typeof value !== "string") return invalid();
    const text = value.replace(/\s+/g, " ").trim();
    return text.length > max ? invalid() : text || null;
};

const read_image = (value: unknown): string | null => {
    if (value == null) return null;
    return typeof value === "string" && value.length <= 2000 && /^https:\/\/\S+$/i.test(value)
        ? value
        : invalid();
};

/** Groups, and the profile of a chat. */
export function group_sockets(io: Server) {
    io.on("connection", (socket: Socket) => {
        const user_sub: string | undefined = socket.data.user?.sub;

        /** Checks who it is, and turns what goes wrong into an error the app knows. */
        const on = (
            event: string,
            handle: (user_sub: string, data: any) => Promise<Record<string, unknown>>,
        ) => {
            socket.on(event, async (data: unknown, callback: Callback) => {
                if (!user_sub) return callback?.({ error: "request_failed_missing_body" });

                try {
                    callback?.(await handle(user_sub, data ?? {}));
                } catch (err) {
                    const code = err instanceof Error ? err.message : "";
                    if (err instanceof InvalidInput || KNOWN_ERRORS.has(code)) {
                        return callback?.({ error: code });
                    }
                    console.error(`[socket:${event}]_failed`, { user_sub, err });
                    callback?.({ error: "request_failed" });
                }
            });
        };

        /** After the answer: a push that fails does not undo what was asked. */
        const after = (event: string, work: Promise<unknown>) => {
            work.catch((err) => console.error(`[socket:${event}]_deliver_failed`, { user_sub, err }));
        };

        // Before a chat is opened from a post or a profile
        on("can-message", async (me, data) => {
            const target = data.receiver_sub != null
                ? read_sub(data.receiver_sub)
                : await get_post_user_sub(read_id(data.post_id));
            if (!target) return { allowed: false, profile_name: null };

            const [blocked, allowed, profile_name] = await Promise.all([
                is_user_blocked(me, target),
                can_message_user(me, target),
                get_user_profile_name(target),
            ]);
            return { allowed: allowed && !blocked, profile_name };
        });

        on("get-addable-users", async (me, data) => {
            const conversation_id =
                data.conversation_id != null ? read_id(data.conversation_id) : null;

            if (conversation_id && !await get_conversation_access(conversation_id, me)) {
                throw new Error("conversation_not_found");
            }

            return get_addable_users(me, {
                query: read_text(data.query, 100) ?? "",
                conversation_id,
                cursor: data.cursor ? { sub: read_sub(data.cursor.sub) } : null,
                limit: Number(data.limit) || undefined,
            });
        });

        on("create-group", async (me, data) => {
            const { conversation_id, message, member_subs } = await create_group(
                me,
                read_subs(data.member_subs),
                read_text(data.name, MAX_GROUP_NAME),
                read_image(data.image_url),
            );

            after("create-group", (async () => {
                await deliver_update(io, me, conversation_id, message);
                await push_added_to_group(io, me, conversation_id, message, member_subs);
            })());
            return { conversation_id };
        });

        on("get-conversation-details", async (me, data) => ({
            details: await get_conversation_details(read_id(data.conversation_id), me),
        }));

        on("add-group-members", async (me, data) => {
            const conversation_id = read_id(data.conversation_id);
            const { message, added } = await add_group_members(
                conversation_id, me, read_subs(data.member_subs),
            );

            if (message) {
                after("add-group-members", (async () => {
                    await deliver_update(io, me, conversation_id, message);
                    await push_added_to_group(io, me, conversation_id, message, added);
                })());
            }
            return { details: await get_conversation_details(conversation_id, me) };
        });

        on("remove-group-member", async (me, data) => {
            const conversation_id = read_id(data.conversation_id);
            const target = read_sub(data.target_sub);
            const message = await remove_group_member(conversation_id, me, target);

            io.to(target).emit("removed-from-group", { conversation_id });
            after("remove-group-member", deliver_update(io, me, conversation_id, message));
            return { details: await get_conversation_details(conversation_id, me) };
        });

        on("leave-group", async (me, data) => {
            const conversation_id = read_id(data.conversation_id);

            // Read before: afterwards they are not in it, and can't see who is
            const others = await get_other_member_subs(conversation_id, me);
            const message = await leave_group(conversation_id, me);

            io.to(me).emit("removed-from-group", { conversation_id, left: true });
            // to([]) is everyone who is connected
            if (others.length > 0) {
                io.to(others).emit("conversation-updated", { conversation_id });
                io.to(others).emit(`new_message_${conversation_id}`, { message });
                io.to(others).emit("inbox-updated", { conversation_id });
            }
            return { success: true };
        });

        on("update-group", async (me, data) => {
            const conversation_id = read_id(data.conversation_id);
            const message = await update_group(conversation_id, me, {
                ...(data.name !== undefined ? { name: read_text(data.name, MAX_GROUP_NAME) } : {}),
                ...(data.image_url !== undefined ? { image_url: read_image(data.image_url) } : {}),
            });

            if (message) after("update-group", deliver_update(io, me, conversation_id, message));
            return { details: await get_conversation_details(conversation_id, me) };
        });

        on("set-nickname", async (me, data) => {
            const conversation_id = read_id(data.conversation_id);
            await set_nickname(
                conversation_id,
                me,
                read_sub(data.target_sub),
                read_text(data.nickname, MAX_NICKNAME),
            );

            after("set-nickname", deliver_update(io, me, conversation_id));
            return { details: await get_conversation_details(conversation_id, me) };
        });

        on("mute-conversation", async (me, data) => {
            if (typeof data.is_muted !== "boolean") invalid();
            const hours = data.hours ?? null;
            if (hours !== null && !MUTE_HOURS.includes(hours)) invalid();
            const conversation_id = read_id(data.conversation_id);
            const muted_until = await set_conversation_muted(conversation_id, me, data.is_muted, hours);
            io.to(me).emit("inbox-updated", { conversation_id });
            return { success: true, muted_until };
        });

        on("get-conversation-media", async (me, data) => {
            if (!["media", "links", "files"].includes(data.kind)) invalid();
            return get_conversation_media(
                read_id(data.conversation_id),
                me,
                data.kind,
                data.cursor != null ? read_id(data.cursor) : null,
            );
        });

        on("search-conversation", async (me, data) => {
            const query = read_text(data.query, 100) ?? "";
            if (query.length < 2) return { messages: [] };
            return {
                messages: await search_conversation(read_id(data.conversation_id), me, query),
            };
        });
    });
}
