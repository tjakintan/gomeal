import { MinimumProfile, UltraMinimumProfile } from "@/types/profile.types";

export const COMMENT_MAX_LENGTH = 1000;

export type Comment = {
    comment_id: number;
    post_id: number;
    /** null for a comment on the post, otherwise the comment this one replies to. */
    parent_comment_id: number | null;
    content: string;
    created_at: Date;
    user: UltraMinimumProfile;
    like_count: number;
    /** Always 0 for a reply: threads are one level deep. */
    reply_count: number;
    liked: boolean;
    is_mine: boolean;
    /** Written by the author of the post. */
    is_author: boolean;
    /** Pinned by the author of the post. Never for a reply. */
    is_pinned: boolean;
    /** Whether the user who is asking may pin it. */
    can_pin: boolean;
};

export type CommentPagination = {
    /** nextCursor of the previous page, null for the first one. */
    cursor: number | null;
    limit: number;
};

export type CommentPage = {
    comments: Comment[];
    nextCursor: number | null;
    hasMore: boolean;
};

export type PostCommentPage = CommentPage & {
    /** Comments and replies on the post. */
    comment_count: number;
};

/** The people who liked a comment. */
export type CommentLikePage = {
    users: MinimumProfile[];
    nextCursor: number | null;
    hasMore: boolean;
};

export type CreateCommentParams = {
    post_id: number;
    user_sub: string;
    content: string;
    /** The comment or reply being answered. */
    parent_comment_id?: number | null;
};

export type CreatedComment = {
    comment: Comment;
    /** Who to tell: the author of what was answered, or the post's owner. */
    receiver_sub: string;
    action_type: "comment" | "reply";
};

export type RemovedComment = {
    comment_id: number;
    post_id: number;
};

/** Errors that are safe to send to the app. Anything else is a server error. */
export const COMMENT_ERRORS = [
    "post_not_found",
    "comment_not_found",
    "comment_empty",
    "comment_too_long",
] as const;

export type CommentError = (typeof COMMENT_ERRORS)[number];
