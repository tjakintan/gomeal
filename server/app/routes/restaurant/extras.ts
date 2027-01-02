import redis from "@/services/redis";

/** What Amazon knows about a restaurant that the table has no columns for. */
export type Extras = { address: string | null; hours: string[] };

export const CACHE_SECONDS = 30 * 24 * 60 * 60;
const NONE: Extras = { address: null, hours: [] };

const key = (id: number) => `restaurant_extras:${id}`;

export const save_extras = async (extras: Map<number, Extras>): Promise<void> => {
    if (!extras.size) return;
    const multi = redis.multi();
    for (const [id, { address, hours }] of extras) {
        multi.set(key(id), JSON.stringify({ address, hours }), { EX: CACHE_SECONDS });
    }
    await multi.exec();
};

/** Adds what is known to each restaurant. Without the cache they stay without. */
export const with_extras = async <T extends { id: number }>(restaurants: T[]): Promise<(T & Extras)[]> => {
    let found: (string | null)[] = [];
    if (restaurants.length && redis.isReady) {
        try {
            found = await redis.mGet(restaurants.map(({ id }) => key(id)));
        } catch (err) {
            console.error("[Restaurant] no extras:", err);
        }
    }
    return restaurants.map((restaurant, i) => ({ ...restaurant, ...(found[i] ? JSON.parse(found[i]) as Extras : NONE) }));
};
