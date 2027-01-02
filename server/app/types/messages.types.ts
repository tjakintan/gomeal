import { MessageStatus, NotificationActionType } from "./notification.types";

import { MinimumProfile, UltraMinimumProfile } from "./profile.types";

export type ConversationType =
    | "direct"
    | "group";

export type MessageType =
    | "text"
    | "gif"
    | "image"
    | "video"
    | "voice"
    | "file"
    | "link"
    /** What happened in a group, such as "added Sam". Only the server makes these. */
    | "system";

export type MessageCursor = {
    sent_at: string;
    id: number | string;
};

export type MessagePage = {
    messages: Message[];
    nextCursor: MessageCursor | null;
    hasMore: boolean;
};

export type MessagePagination = {
    cursor: MessageCursor | null;
    limit: number;
    anchor_id?: number | null;
};

export interface Conversation {

    id: number;

    post_id: number | null;

    type: ConversationType;

    created_at: Date;

    capacity: number | null;

    created_by: string;

};

export type MessageInput = {
    content: string;
    message_type?: MessageType;
    media_group_id?: string | null;
    file_name?: string | null;
    file_size?: number | null;
    duration_ms?: number | null;
    waveform?: number[] | null;
    reply_to_id?: number | null;
};

/** Someone in a chat. People who left stay in the list, so their old messages keep a name. */
export type ChatMember = UltraMinimumProfile & {
    role: "admin" | "member";
    status: "accepted" | "left" | "pending";
    nickname: string | null;
    /** Groups only: the newest message they have seen. */
    last_read_message_id: number | null;
};

export interface InboxConversation {

    conversation: DirectConversation | GroupConversation;

    /** null for a group. */
    other_user: MinimumProfile | null;

    last_message?: Message;

    unread_count: number;

    is_muted: boolean;

    /** When a timed mute ends. null: until they change it. */
    muted_until: Date | null;

    /** What the other person is called in this chat. Direct chats only. */
    nickname?: string | null;

    /** Groups only. */
    group?: {
        /** A few people for the picture, without yourself. */
        members: UltraMinimumProfile[];
        member_count: number;
        last_sender_name: string | null;
        /** How many others have seen the last message. */
        seen_count: number;
    };

};

export interface GroupConversation {

    id: number;

    type: "group";

    created_at: Date;

    created_by: string | null;

    name: string | null;

    image_url: string | null;

};


export interface DirectConversation {

    id: number;

    type: "direct";

    created_at: Date;

    created_by: string;

};

export interface Reply {

    id: number;

    sender_sub: string;

    content: string;

    message_type: MessageType;

    status: MessageStatus;

    file_name?: string | null;

    file_size?: number | null;

    duration_ms?: number | null;

    waveform?: number[] | null;

};

export interface Message {

    id: number;

    conversation_id: number;

    sender_sub: string;

    content: string;

    message_type: MessageType;

    media_group_id: string | null;

    file_name?: string | null;

    file_size?: number | null;

    duration_ms?: number | null;

    waveform?: number[] | null;

    reply_to_id: number | null;
    
    reply_to?: Reply | null;

    sent_at: Date;

    is_read: boolean;

    status: MessageStatus;

    status_created_on: Date;

};


export interface ConversationData {
    conversation: DirectConversation | GroupConversation;

    /** null for a group. */
    receiver_sub: string | null;

    sender_sub: string;

    isNew: boolean;

    messages: Message[];

    /** null for a group. */
    other_user: UltraMinimumProfile | null;

    members: ChatMember[];

    is_muted: boolean;

    /** When a timed mute ends. null: until they change it. */
    muted_until: Date | null;

    /** false when the other person does not take messages from you. */
    can_message: boolean;

    hasMore: boolean;

    nextCursor: MessageCursor | null;
};

/** What the profile of a chat shows. */
export type ConversationDetails = Pick<
    ConversationData,
    "conversation" | "members" | "is_muted" | "muted_until" | "can_message"
>;

export type ConversationMediaKind = "media" | "links" | "files";

export type MessageSearchRow = {
    message_id: number;
    conversation_id: number;
    sender_sub: string;
    content: string;
    message_type: MessageType;
    sent_at: Date;
    /** Groups only. Then the profile below is of the sender. */
    group_name?: string | null;
    is_group?: boolean;
    other_user_sub: string;
    profile_name: string;
    first_name: string;
    last_name: string;
    profile_img_url: string | null;
    badge: any;
    avatar: any;
    xp: number;
    level: number;
    bio: string | null;
    tag_color: string | null;
    favorite_food: string | null;
};
