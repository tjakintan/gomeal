export type Target =
    | { type: "recipe"; postId: number; userSub: string; snapshot: object }
    | { type: "comment"; commentId: number; userSub: string; snapshot: object }
    | { type: "bio" | "website"; userSub: string; snapshot: object };

// The worker calls a recipe "post". The database calls it "recipe".
export type WorkerContentType = "post" | "comment" | "bio" | "website";

/** SQS message body. Must match ModerationEvent in the worker. */
export type ModerationEvent = {
    content_type: WorkerContentType;
    content_id: number | string; // post or comment id, or user sub for bio and website
    user_sub: string;
    moderation_id: number;
    version: number;
};

export type Violation = {
    field: string;
    category: string;
    source: string;
};

export type RejectionNotice = {
    moderation_id: number;
    user_sub: string;
    content_type: WorkerContentType;
    post_id: number | null;
    content: string | null;
    violations: Violation[];
};