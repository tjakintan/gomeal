
import { get_messages } from "../messages/messages";
import { get_post_user_sub } from "./actions";
import {
    start_direct_conversation,
    get_direct_conversation,
    get_conversation_other_user_sub,
    get_direct_conversation_by_id,
} from "@/routes/messages/conversation";
import { get_conversation_access, get_conversation_details } from "@/routes/messages/group";
import { can_message_user } from "@/routes/user/message_settings";
import {
    ConversationData,
    MessageCursor,
    MessagePagination,
} from "@/types/messages.types";

const DEFAULT_PAGINATION: MessagePagination = {
    cursor: null,
    limit: 30,
};

export const getDirectMessagesFromPostId = async (
    sender_sub: string,
    post_id: number,
    pagination: MessagePagination = DEFAULT_PAGINATION,
): Promise<ConversationData | void> => {
    try {
        const receiver_sub = await get_post_user_sub(post_id);

        if (!receiver_sub) {
            throw new Error("post_not_found_or_not_active");
        }

        if (sender_sub === receiver_sub) {
            return;
        }

        let result = await get_direct_conversation(
            sender_sub,
            receiver_sub,
        );

        let isNew = false;

        if (!result) {
            if (!await can_message_user(sender_sub, receiver_sub)) {
                throw new Error("message_not_allowed");
            }

            result = await start_direct_conversation(
                sender_sub,
                receiver_sub,
            );
            isNew = true;
        }

        const { other_user } = result;
        const details = await get_conversation_details(result.conversation.id, sender_sub);
        const { conversation } = details;

        const messagePage = await get_messages(
            conversation.id,
            sender_sub,
            pagination,
        );

        return {
            ...details,
            other_user,
            receiver_sub,
            sender_sub,
            isNew,
            messages: messagePage.messages,
            hasMore: messagePage.hasMore,
            nextCursor: messagePage.nextCursor,
        };
    } catch (err) {
        console.error("[getDirectMessagesFromPostId]_failed", {
            sender_sub,
            post_id,
            err,
        });
        throw err;
    }
};

export const getDirectMessagesFromConversationId = async (
    sender_sub: string,
    conversation_id: number,
    pagination: MessagePagination = DEFAULT_PAGINATION,
): Promise<ConversationData | void> => {
    try {
        const access = await get_conversation_access(conversation_id, sender_sub);

        if (access?.type === "group") {
            const details = await get_conversation_details(conversation_id, sender_sub);
            const page = await get_messages(
                conversation_id,
                sender_sub,
                pagination,
                { skipAccessCheck: true, since: access.joined_at },
            );

            return {
                ...details,
                ...page,
                other_user: null,
                receiver_sub: null,
                sender_sub,
                isNew: false,
            };
        }

        const result = await get_direct_conversation_by_id(
            conversation_id,
            sender_sub,
        );

        if (!result) throw new Error("conversation_not_found");

        const { other_user, receiver_sub } = result;
        const details = await get_conversation_details(conversation_id, sender_sub);
        const { conversation } = details;

        // Access was fully verified above, so skip the re-check.
        const messagePage = await get_messages(
            conversation.id,
            sender_sub,
            pagination,
            { skipAccessCheck: true },
        );

        return {
            ...details,
            other_user,
            receiver_sub,
            sender_sub,
            isNew: false,
            messages: messagePage.messages,
            hasMore: messagePage.hasMore,
            nextCursor: messagePage.nextCursor,
        };
    } catch (err) {
        console.error("[getDirectMessagesFromConversationId]_failed", {
            sender_sub,
            conversation_id,
            err,
        });
        throw err;
    }
};

export const getDirectMessagesFromReceiverSub = async (
    sender_sub: string,
    receiver_sub: string,
    pagination: MessagePagination = DEFAULT_PAGINATION,
): Promise<ConversationData | void> => {
    try {
        if (!receiver_sub) {
            throw new Error("receiver_not_found");
        }

        if (sender_sub === receiver_sub) {
            return;
        }

        let result = await get_direct_conversation(
            sender_sub,
            receiver_sub,
        );

        let isNew = false;

        if (!result) {
            if (!await can_message_user(sender_sub, receiver_sub)) {
                throw new Error("message_not_allowed");
            }

            result = await start_direct_conversation(
                sender_sub,
                receiver_sub,
            );
            isNew = true;
        }

        const { other_user } = result;
        const details = await get_conversation_details(result.conversation.id, sender_sub);
        const { conversation } = details;

        const messagePage = await get_messages(
            conversation.id,
            sender_sub,
            pagination,
        );

        return {
            ...details,
            other_user,
            receiver_sub,
            sender_sub,
            isNew,
            messages: messagePage.messages,
            hasMore: messagePage.hasMore,
            nextCursor: messagePage.nextCursor,
        };
    } catch (err) {
        console.error("[getDirectMessagesFromReceiverSub]_failed", {
            sender_sub,
            receiver_sub,
            err,
        });
        throw err;
    }
};
