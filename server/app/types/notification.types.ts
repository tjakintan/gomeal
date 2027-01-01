import { MediaType } from "@/types/media.types";
import { Avatar } from "../types/user.types";
import { UltraMinimumProfile } from "@/types/profile.types";

export type MessageStatus = "active" | "deleted" | "archived";

export const POST_NOTIF_TYPES = [
    "like",
    "star",
    "cook",
    "trend",
    "recommendation",
] as const;

export const SYSTEM_NOTIF_TYPES = [
    "cooking_reminder",
    "streak_reminder",
    "missed_message",
    "leaderboard",
    "content_removed",
] as const;

export type PostNotifType = (typeof POST_NOTIF_TYPES)[number];
export type SystemNotifType = (typeof SYSTEM_NOTIF_TYPES)[number];

export type NotificationActionType =
    | "message"
    | "like"
    | "cook"
    | "trend"
    | "recommendation"
    | "star"
    | "post"
    | "cooking_reminder"
    | "streak_reminder"
    | "missed_message"
    | "leaderboard"
    | "content_removed"
    | "comment"
    | "reply"
    | "comment_like";

export type NotificationSettings = {
    likes: boolean;
    messages: boolean;
    cook: boolean;
    stars: boolean;
    /** Someone comments on your post. */
    comments: boolean;
    /** Someone replies to your comment. */
    replies: boolean;
    cookingReminderTime: string | null;
    /** Hours before a planned meal, null is off. */
    mealPlanReminderHours: number | null;
    timezone: string;
};

export const defaultNotificationSettings: NotificationSettings = {
    likes: true,
    messages: true,
    cook: true,
    stars: true,
    comments: true,
    replies: true,
    cookingReminderTime: null,
    mealPlanReminderHours: null,
    timezone: "UTC",
};

export interface CreateNotificationParams {
    receiver_sub: string;
    actor_sub: string;
    action_type: NotificationActionType;
    post_id?: number | null;
    conversation_id?: number | null;
    /** Required for "comment", "reply" and "comment_like". */
    comment_id?: number | null;
}

export type GroupedPostNotificationCard = {
    post_id: number;
    created_at: Date;
    is_read: boolean;
    actor_count: number;
    actors: UltraMinimumProfile[];
    dish_name: string;
    dish_media_url: string;
    dish_media_type: MediaType;
};

export type LikeNotificationCard = GroupedPostNotificationCard;
export type CookNotificationCard = GroupedPostNotificationCard;
export type StarNotificationCard = GroupedPostNotificationCard;

export type TrendNotificationCard = {
    post_id: number;
    created_at: Date;
    is_read: boolean;
    actor_avatar: Avatar;
    actor_profile_name: string;
    dish_name: string;
    dish_media_url: string;
    dish_media_type: MediaType;
    trend_rank: number;
};

export type RecommendationNotificationCard = {
    post_id: number;
    created_at: Date;
    is_read: boolean;
    dish_name: string;
    dish_media_url: string;
    dish_media_type: MediaType;
    similarity?: number;
};

export type CookingReminderNotificationCard = {
    created_at: Date;
    is_read: boolean;
    reminder_time: string | null;
};

export type StreakReminderNotificationCard = {
    created_at: Date;
    is_read: boolean;
    current_streak: number;
    /** false once a day was missed: current_streak is then the streak that was lost. */
    is_alive?: boolean;
};

export type LeaderboardChange = "top" | "up" | "down";

export type LeaderboardNotificationCard = {
    created_at: Date;
    is_read: boolean;
    kind: LeaderboardChange;
    rank: number | null;
};

/** One card per comment. Both "comment" and "reply" use it. */
export type CommentNotificationCard = {
    comment_id: number;
    /** The thread the comment is in, null if it is on the post itself. */
    parent_comment_id: number | null;
    post_id: number;
    created_at: Date;
    is_read: boolean;
    actor_avatar: Avatar;
    actor_profile_name: string;
    user_sub: string;
    content: string;
    dish_name: string;
    dish_media_url: string;
    dish_media_type: MediaType;
};

/** One card per comment, for everyone who liked it. */
export type CommentLikeNotificationCard = GroupedPostNotificationCard & {
    comment_id: number;
    /** What was liked. */
    content: string;
};

export type RemovedContent = "post" | "comment" | "bio" | "website";

export type ContentRemovedNotificationCard = {
    moderation_id: number;
    created_at: Date;
    is_read: boolean;
    content: RemovedContent;
    reason: string;
    /** Only for posts. */
    dish_name: string | null;
};

export type MissedMessageNotificationCard = {
    conversation_id: number;
    created_at: Date;
    is_read: boolean;
    actor_avatar: Avatar;
    actor_profile_name: string;
    user_sub: string;
    missed_count: number;
    is_group?: boolean;
    /** null for a group without a name. */
    group_name?: string | null;
};

export type MessageNotificationCard = {
    conversation_id: number;
    created_at: Date;
    is_read: boolean;
    actor_avatar: Avatar;
    actor_profile_name: string;
    content: string;
    user_sub: string;
    is_group?: boolean;
    /** null for a group without a name. */
    group_name?: string | null;
};

export type NotificationCard = {
    like: LikeNotificationCard[];
    message: MessageNotificationCard[];
    cook: CookNotificationCard[];
    trend: TrendNotificationCard[];
    recommendation: RecommendationNotificationCard[];
    star: StarNotificationCard[];
    cooking_reminder: CookingReminderNotificationCard[];
    streak_reminder: StreakReminderNotificationCard[];
    missed_message: MissedMessageNotificationCard[];
    leaderboard?: LeaderboardNotificationCard[];
    content_removed?: ContentRemovedNotificationCard[];
    comment?: CommentNotificationCard[];
    reply?: CommentNotificationCard[];
    comment_like?: CommentLikeNotificationCard[];
};

export interface Notification {
    id: number;
    receiver_sub: string;
    actor_sub: string | null;
    action_type: NotificationActionType;
    post_id: number | null;
    created_at: Date;
    is_read: boolean;
    status: MessageStatus;
    status_created_on: Date | null;
    conversation_id: number | null;
    comment_id: number | null;
}

export type DeleteNotificationParams =
    | {
        action_type: "message" | "missed_message";
        conversation_id: number;
    }
    | {
        action_type:
            | "like"
            | "cook"
            | "star"
            | "trend"
            | "recommendation";
        post_id: number;
    }
    | {
        action_type: "cooking_reminder" | "streak_reminder" | "leaderboard";
    }
    | {
        action_type: "content_removed";
        moderation_id: number;
    }
    | {
        action_type: "comment" | "reply" | "comment_like";
        comment_id: number;
    };

export type PushTokenPlatform = "ios" | "android" | "web";

export interface PushToken {
    id: number;
    user_sub: string;
    token: string;
    platform: PushTokenPlatform | null;
    native_token?: string | null;
    device_id: string | null;
    created_at: Date;
    updated_at: Date;
    last_used_at: Date | null;
}

export type PushTokenRow = Pick<
    PushToken,
    "token" | "platform" | "native_token"
>;

export type NotificationPage = {
    notifications: NotificationCard;
    nextCursor: string | null;
    hasMore: boolean;
    unread_count?: number;
};
