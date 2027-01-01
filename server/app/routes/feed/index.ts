import redis from "@/services/redis";
import express from "express";

import {
    AuthenticatedRequest,
    authenticate,
} from "@/middleware/authenticate";

import {
    fetch_feed_post_by_id_feed_card,
    fetch_post_by_id_full_post,
} from "./feed";

import { fetch_reel_posts_by_ids } from "./Reel";
import { getFeedActionCounts } from "./actions";
import { fetchFeedProfile } from "./feedUser";
import { comment_error, get_comment_likes, get_comment_replies, get_post_comments } from "./comment";

import { _rank, getTrend } from "@/services/ml";

import {
    get_search_users_by_subs,
    get_search_posts_by_ids,
} from "../search/action";

import { FeedScopeType } from "@/types/feed.types";

const feed_router = express.Router();

/* -------------------------------------------------------------------------- */
/* CONFIGURATION                                                               */
/* -------------------------------------------------------------------------- */

const RANK_TTL_SECONDS = 60 * 2;

const MAX_PAGE_LIMIT = 30;

const ML_RANK_LIMIT = 200;
const ML_TREND_LIMIT = 20;
const ML_RANK_LIMIT_SCOPED = 75;

/* -------------------------------------------------------------------------- */
/* RANKED FEED CACHE                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Redis stores ranked post IDs only.
 *
 * Video status and rendition information are retrieved from PostgreSQL
 * through the feed/reel queries, so processing updates remain fresh.
 */
const getRankedFeed = async (
    user_sub: string,
    limit: number,
    selectedScope?: FeedScopeType,
    markSeen = false,
    forceRefresh = false
): Promise<number[]> => {
    const key = `rank:${user_sub}:${selectedScope ?? "all"}:${markSeen ? 1 : 0}`;

    if (!forceRefresh) {
        const cached = await redis.get(key);

        if (cached) {
            try {
                const parsed = JSON.parse(cached);

                if (Array.isArray(parsed)) {
                    const ids = parsed
                        .map(Number)
                        .filter(Number.isFinite);

                    if (ids.length > 0) {
                        return ids;
                    }
                }
            } catch {
                // Invalid cache; regenerate ranking.
            }
        }
    }

    const { post_ids } = await _rank(
        user_sub,
        limit,
        selectedScope,
        markSeen
    );

    const ids: number[] = Array.isArray(post_ids)
        ? post_ids.map(Number).filter(Number.isFinite)
        : [];

    // Don't cache empty results.
    if (ids.length > 0) {
        await redis.set(
            key,
            JSON.stringify(ids),
            { EX: RANK_TTL_SECONDS }
        );
    }

    return ids;
};

/* -------------------------------------------------------------------------- */
/* PAGINATION                                                                  */
/* -------------------------------------------------------------------------- */

const getPagination = (
    req: express.Request
): { limit: number; cursor: number } | null => {
    const limit = Number.parseInt(String(req.params.limit), 10);
    const cursor = Number(req.query.cursor ?? 0);

    if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        !Number.isInteger(cursor) ||
        cursor < 0
    ) {
        return null;
    }

    return {
        limit: Math.min(limit, MAX_PAGE_LIMIT),
        cursor,
    };
};

const getRankingOptions = (req: express.Request) => {
    const selectedScope = req.query.selectedScope as
        | FeedScopeType
        | undefined;

    return {
        selectedScope,
        markSeen: req.query.markSeen === "true",
        forceRefresh: req.query.forceRefresh === "true",
        rankingLimit: selectedScope
            ? ML_RANK_LIMIT_SCOPED
            : ML_RANK_LIMIT,
    };
};

/* -------------------------------------------------------------------------- */
/* TREND                                                                       */
/* -------------------------------------------------------------------------- */

feed_router.get(
    "/trend",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const user_sub = String(req.user?.sub ?? "");

        if (!user_sub) {
            return res.status(400).json({
                error: "missing_field",
            });
        }

        try {
            const { post_ids, user_subs } = await getTrend(
                user_sub,
                ML_TREND_LIMIT
            );

            const [trending_post, trending_user] = await Promise.all([
                get_search_posts_by_ids(post_ids || [], user_sub),
                get_search_users_by_subs(user_subs || [], user_sub),
            ]);

            return res.status(200).json({
                trending_post,
                trending_user,
            });
        } catch (error) {
            console.error("failed_to_fetch_trend", error);

            return res.status(500).json({
                error: "failed_to_fetch_trend",
            });
        }
    }
);

/* -------------------------------------------------------------------------- */
/* FETCH FEED POSTS                                                            */
/* -------------------------------------------------------------------------- */

feed_router.get(
    "/fetch-post/:limit",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const user_sub = String(req.user?.sub ?? "");

        const pagination = getPagination(req);

        if (!user_sub || !pagination) {
            return res.status(400).json({
                error: "request_failed_missing_body",
            });
        }

        const { limit, cursor } = pagination;

        const {
            selectedScope,
            markSeen,
            forceRefresh,
            rankingLimit,
        } = getRankingOptions(req);

        try {
            const post_ids = await getRankedFeed(
                user_sub,
                rankingLimit,
                selectedScope,
                markSeen,
                forceRefresh
            );

            const pageIds = post_ids.slice(
                cursor,
                cursor + limit
            );

            const posts = await Promise.all(
                pageIds.map(async (post_id) => {
                    try {
                        return await fetch_feed_post_by_id_feed_card(
                            post_id,
                            user_sub
                        );
                    } catch (error) {
                        if (
                            error instanceof Error &&
                            error.message === `Feed post ${post_id} not found`
                        ) {
                            console.warn(
                                `[Feed] Skipping deleted or unavailable post: ${post_id}`
                            );

                            return null;
                        }

                        throw error;
                    }
                })
            );

            const ranked_posts = posts.filter(
                (post): post is NonNullable<typeof post> => post !== null
            );

            // Advance by IDs consumed, not returned cards.
            const nextCursor = cursor + pageIds.length;

            return res.status(200).json({
                posts: ranked_posts,
                nextCursor,
                hasMore: nextCursor < post_ids.length,
            });
        } catch (error) {
            console.error("failed_to_fetch_posts", error);

            return res.status(500).json({
                error: "failed_to_fetch_posts",
            });
        }
    }
);

/* -------------------------------------------------------------------------- */
/* FETCH REELS                                                                 */
/* -------------------------------------------------------------------------- */

feed_router.get(
    "/fetch-reel/:limit",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const user_sub = String(req.user?.sub ?? "");

        const pagination = getPagination(req);

        if (!user_sub || !pagination) {
            return res.status(400).json({
                error: "request_failed_missing_body",
            });
        }

        const { limit, cursor } = pagination;

        const {
            selectedScope,
            markSeen,
            forceRefresh,
            rankingLimit,
        } = getRankingOptions(req);

        try {
            const post_ids = await getRankedFeed(
                user_sub,
                rankingLimit,
                selectedScope,
                markSeen,
                forceRefresh
            );

            const pageIds = post_ids
                .slice(cursor, cursor + limit);

            // Fetch reels and their video metadata in one database query.
            const ranked_reels = await fetch_reel_posts_by_ids(
                pageIds,
                user_sub
            );

            // Advance by IDs consumed, not returned reels.
            const nextCursor = cursor + pageIds.length;

            return res.status(200).json({
                reels: ranked_reels,
                nextCursor,
                hasMore: nextCursor < post_ids.length,
            });
        } catch (error) {
            console.error("failed_to_fetch_reels", error);

            return res.status(500).json({
                error: "failed_to_fetch_reels",
            });
        }
    }
);

/* -------------------------------------------------------------------------- */
/* FETCH POST ACTION COUNTS                                                    */
/* -------------------------------------------------------------------------- */

feed_router.post(
    "/fetch-count/:post_id",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const post_id = Number(req.params.post_id);

        if (!Number.isInteger(post_id) || post_id <= 0) {
            return res.status(400).json({
                error: "request_failed_missing_body",
            });
        }

        try {
            const counts = await getFeedActionCounts(post_id);

            return res.status(200).json({
                counts,
            });
        } catch (error) {
            console.error("failed_to_fetch_counts", error);

            return res.status(500).json({
                error: "failed_to_fetch_counts",
            });
        }
    }
);

/* -------------------------------------------------------------------------- */
/* FETCH POST USER PROFILE                                                     */
/* -------------------------------------------------------------------------- */

feed_router.get(
    "/fetch-post-user-profile/:post_id",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const requester_sub = String(req.user?.sub ?? "");
        const post_id = Number(req.params.post_id);

        const limit = Math.min(
            Math.max(Number(req.query.limit ?? 100), 1),
            200
        );

        if (!requester_sub) {
            return res.status(401).json({
                error: "unauthorized",
            });
        }

        if (!Number.isInteger(post_id) || post_id <= 0) {
            return res.status(400).json({
                error: "request_failed_missing_post_id",
            });
        }

        try {
            const card = await fetchFeedProfile({
                type: "post_id",
                post_id,
                requester_sub,
                limit,
            });

            return res.status(200).json(card);
        } catch (error) {
            if (
                error instanceof Error &&
                ["post_not_found", "user_not_found"].includes(error.message)
            ) {
                return res.status(404).json({
                    error: "not_found",
                });
            }

            console.error("failed_to_fetch_post_user", error);

            return res.status(500).json({
                error: "failed_to_fetch_post_user",
            });
        }
    }
);

/* -------------------------------------------------------------------------- */
/* FETCH USER PROFILE                                                          */
/* -------------------------------------------------------------------------- */

feed_router.get(
    "/fetch-user-profile/:user_sub",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const requester_sub = String(req.user?.sub ?? "");
        const user_sub = String(req.params.user_sub ?? "").trim();

        const limit = Math.min(
            Math.max(Number(req.query.limit ?? 100), 1),
            200
        );

        if (!requester_sub) {
            return res.status(401).json({
                error: "unauthorized",
            });
        }

        if (!user_sub) {
            return res.status(400).json({
                error: "request_failed_missing_user_sub",
            });
        }

        try {
            const card = await fetchFeedProfile({
                type: "user_sub",
                user_sub,
                requester_sub,
                limit,
            });

            return res.status(200).json(card);
        } catch (error) {
            if (
                error instanceof Error &&
                error.message === "user_not_found"
            ) {
                return res.status(404).json({
                    error: "not_found",
                });
            }

            console.error("failed_to_fetch_user_profile", error);

            return res.status(500).json({
                error: "failed_to_fetch_user_profile",
            });
        }
    }
);

/* -------------------------------------------------------------------------- */
/* FETCH COMMENTS                                                              */
/* -------------------------------------------------------------------------- */

const COMMENT_PAGE_LIMIT = 20;

/** Sends one page of comments: ?cursor=<nextCursor of the last page>&limit=20 */
const sendComments = async <T>(
    req: AuthenticatedRequest,
    res: express.Response,
    id: number,
    load: (
        id: number,
        user_sub: string,
        page: { cursor: number | null; limit: number }
    ) => Promise<T>
) => {
    const user_sub = String(req.user?.sub ?? "");
    const limit = Number(req.query.limit ?? COMMENT_PAGE_LIMIT);
    const cursor = req.query.cursor === undefined ? null : Number(req.query.cursor);

    const isId = (value: number) => Number.isSafeInteger(value) && value > 0;

    if (!user_sub || !isId(id) || !isId(limit) || (cursor !== null && !isId(cursor))) {
        return res.status(400).json({
            error: "request_failed_missing_body",
        });
    }

    try {
        const page = await load(id, user_sub, {
            cursor,
            limit: Math.min(limit, MAX_PAGE_LIMIT),
        });

        return res.status(200).json(page);
    } catch (error) {
        const code = comment_error(error, "failed_to_fetch_comments");

        if (code !== "failed_to_fetch_comments") {
            return res.status(404).json({ error: code });
        }

        console.error("failed_to_fetch_comments", error);

        return res.status(500).json({ error: code });
    }
};

feed_router.get(
    "/comments/:post_id",
    authenticate,
    (req: AuthenticatedRequest, res) =>
        sendComments(req, res, Number(req.params.post_id), get_post_comments)
);

feed_router.get(
    "/comments/:comment_id/replies",
    authenticate,
    (req: AuthenticatedRequest, res) =>
        sendComments(req, res, Number(req.params.comment_id), get_comment_replies)
);

feed_router.get(
    "/comments/:comment_id/likes",
    authenticate,
    (req: AuthenticatedRequest, res) =>
        sendComments(req, res, Number(req.params.comment_id), get_comment_likes)
);

/* -------------------------------------------------------------------------- */
/* FETCH FULL POST                                                             */
/* -------------------------------------------------------------------------- */

feed_router.get(
    "/:post_id",
    authenticate,
    async (req: AuthenticatedRequest, res) => {
        const post_id = Number(req.params.post_id);
        const user_sub = String(req.user?.sub ?? "");

        if (!user_sub) {
            return res.status(401).json({
                error: "unauthorized",
            });
        }

        if (!Number.isInteger(post_id) || post_id <= 0) {
            return res.status(400).json({
                error: "failed_to_fetch_post_id",
            });
        }

        try {
            const post = await fetch_post_by_id_full_post(
                post_id,
                user_sub
            );

            return res.status(200).json(post);
        } catch (error) {
            console.error("failed_to_fetch_post", error);

            return res.status(500).json({
                error: "failed_to_fetch_post",
            });
        }
    }
);

export default feed_router;
