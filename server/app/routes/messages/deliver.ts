import { Server } from "socket.io";
import { Message } from "@/types/messages.types";
import { push_alert_user_device } from "@/services/push";
import { create_notification } from "../user/notification";
import { get_user_profile_image } from "../user/getProfile";
import {
    filter_unmuted,
    get_conversation_access,
    get_group_title,
    get_member_name,
    get_other_member_subs,
} from "./group";
import { get_message_group_image_urls } from "./messages";

/** How many people of a group are pushed to at the same time. */
const PUSH_BATCH = 10;

const is_url = (url: unknown): url is string =>
    typeof url === "string" && /^https:\/\/\S+$/i.test(url);

/** "Sent you 3 images", or "Sent 3 images" in a group. */
export const describe_messages = (
    messages: Pick<Message, "message_type" | "content">[],
    image_count: number,
    is_group: boolean,
): string => {
    const sent = is_group ? "Sent" : "Sent you";
    if (image_count > 1) return `${sent} ${image_count} images`;
    if (image_count === 1) return `${sent} an image`;

    const [first] = messages;
    switch (first.message_type) {
        case "image": return `${sent} an image`;
        case "gif": return `${sent} a GIF`;
        case "video": return `${sent} a video`;
        case "voice": return `${sent} a voice message`;
        case "file": return `${sent} a file`;
        case "link": return `${sent} a link`;
        default: return first.content.slice(0, 80);
    }
};

/**
 * Tells everyone in the chat about messages that were just saved, and pushes to the others.
 * Messages that were sent together give one push.
 *
 * A push from a group has the person as its title and the group as its subtitle.
 * Nobody who muted the chat gets one.
 */
export const deliver_messages = async (
    io: Server,
    sender_sub: string,
    conversation_id: number,
    messages: Message[],
): Promise<void> => {
    if (messages.length === 0) return;

    const [access, others] = await Promise.all([
        get_conversation_access(conversation_id, sender_sub),
        get_other_member_subs(conversation_id, sender_sub),
    ]);

    const everyone = [sender_sub, ...others];
    for (const message of messages) {
        io.to(everyone).emit(`new_message_${conversation_id}`, { message });
    }
    io.to(everyone).emit("inbox-updated", { conversation_id });

    const is_group = access?.type === "group";
    const [first] = messages;

    // Photos can also come in one by one, with the same group id
    const image_urls =
        messages.length === 1 && first.message_type === "image" && first.media_group_id
            ? await get_message_group_image_urls(conversation_id, first.media_group_id, sender_sub)
            : messages.filter((m) => m.message_type === "image").map((m) => m.content).filter(is_url);

    await push_to_members(io, {
        actor_sub: sender_sub,
        conversation_id,
        receiver_subs: others,
        is_group,
        message: first,
        body: describe_messages(
            messages,
            messages.length === 1 ? 0 : image_urls.length,
            is_group,
        ),
        count: messages.filter((m) => m.message_type === first.message_type).length,
        image_urls,
    });
};

/** Something changed about the chat itself: who is in it, its name, its picture or a nickname. */
export const deliver_update = async (
    io: Server,
    actor_sub: string,
    conversation_id: number,
    message?: Message | null,
): Promise<void> => {
    const everyone = [actor_sub, ...await get_other_member_subs(conversation_id, actor_sub)];

    // First who is in it, so the app knows the names in the message that comes next
    io.to(everyone).emit("conversation-updated", { conversation_id });
    if (message) io.to(everyone).emit(`new_message_${conversation_id}`, { message });
    io.to(everyone).emit("inbox-updated", { conversation_id });
};

/** For the people who were just put in a group. */
export const push_added_to_group = (
    io: Server,
    actor_sub: string,
    conversation_id: number,
    message: Message,
    receiver_subs: string[],
): Promise<void> =>
    push_to_members(io, {
        actor_sub,
        conversation_id,
        receiver_subs,
        is_group: true,
        message: { ...message, content: "Added you to the group" },
        body: "Added you to the group",
        count: 1,
        image_urls: [],
    });

const push_to_members = async (
    io: Server,
    args: {
        actor_sub: string;
        conversation_id: number;
        receiver_subs: string[];
        is_group: boolean;
        message: Message;
        body: string;
        count: number;
        image_urls: string[];
    },
): Promise<void> => {
    const { actor_sub, conversation_id, is_group, message } = args;

    const receivers = await filter_unmuted(conversation_id, args.receiver_subs);
    if (receivers.length === 0) return;

    const [title, profile_image_url] = await Promise.all([
        get_member_name(conversation_id, actor_sub),
        get_user_profile_image(actor_sub),
    ]);

    const push = async (receiver_sub: string) => {
        const notification = await create_notification({
            receiver_sub,
            actor_sub,
            action_type: "message",
            conversation_id,
        });
        if (!notification) return;

        io.to(receiver_sub).emit("new-notification");

        // A group without a name is called after the others in it, so it differs per person
        const group_name = is_group ? await get_group_title(conversation_id, receiver_sub) : null;

        await push_alert_user_device(io, {
            receiver_sub,
            title,
            group_name,
            body: args.body,
            message_type: message.message_type,
            content: message.content,
            count: args.count,
            image_urls: args.image_urls,
            data: {
                type: "message",
                sender_id: actor_sub,
                conversation_id: String(conversation_id),
                message_id: String(message.id),
                profile_image_url,
                ...(group_name ? { group_name } : {}),
                ...(message.media_group_id ? { media_group_id: message.media_group_id } : {}),
            },
        });
    };

    for (let i = 0; i < receivers.length; i += PUSH_BATCH) {
        const results = await Promise.allSettled(receivers.slice(i, i + PUSH_BATCH).map(push));
        for (const result of results) {
            // one bad token must not keep the others from getting theirs
            if (result.status === "rejected") {
                console.error("[messages:push]_failed", { conversation_id, err: result.reason });
            }
        }
    }
};
