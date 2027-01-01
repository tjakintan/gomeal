
import { Server, Socket } from "socket.io";
import { _get_trending_ingredients } from "./ingredient";

export function cook_sockets(io: Server) {

    io.on("connection", (socket: Socket) => {

        const user_sub = socket.data.user?.sub;

        if (user_sub) {
            socket.join(user_sub);
        }

        socket.on("get-trending-ingredients", async (data, callback) => {

            const {
                days = 30,
                limit = 10,
                cursor = null,
            } = data ?? {};

            if (!user_sub) {
                return callback?.({ error: "request_failed_missing_body" });
            }

            const windowDays = Number(days);
            const pageLimit = Number(limit);

            if (
                !Number.isInteger(windowDays) ||
                windowDays < 1 ||
                windowDays > 90
            ) {
                return callback?.({ error: "invalid_days" });
            }

            if (
                !Number.isInteger(pageLimit) ||
                pageLimit < 1 ||
                pageLimit > 50
            ) {
                return callback?.({ error: "invalid_limit" });
            }

            // Validate occurrence-based pagination cursor.
            if (
                cursor !== null &&
                (
                    typeof cursor !== "object" ||
                    !Number.isSafeInteger(cursor.occurrence_count) ||
                    cursor.occurrence_count < 0 ||
                    !Number.isSafeInteger(Number(cursor.id)) ||
                    Number(cursor.id) <= 0
                )
            ) {
                return callback?.({ error: "invalid_cursor" });
            }

            try {

                const page = await _get_trending_ingredients({
                    days: windowDays,
                    limit: pageLimit,

                    cursor: cursor
                        ? {
                            occurrence_count: cursor.occurrence_count,
                            id: Number(cursor.id),
                        }
                        : null,
                });

                callback?.(page);

            } catch (err) {

                console.error("[socket:get-trending-ingredients]_failed", {
                    user_sub,
                    days: windowDays,
                    limit: pageLimit,
                    cursor,
                    err,
                });

                callback?.({
                    error: "failed_to_get_trending_ingredients",
                });
            }
        });

    });
}
