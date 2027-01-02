import db from "@/services/db";
import redis from "@/services/redis";
import { find_restaurants } from "@/services/places";
import { Bounds, FoundRestaurant, MapCell, MapRestaurant } from "@/types/restaurant.types";
import { CACHE_SECONDS, save_extras, with_extras } from "./extras";
import { NamedFilter } from "./filters";
import { RESTAURANT_COLUMNS, toRestaurant } from "./restaurant";

/**
 * Squares from about a town to a few streets. A search finds 100 places at most, so a city
 * only has all of its restaurants in the smaller ones, which the app asks for closer up.
 */
export const MIN_CELL_ZOOM = 13;
export const MAX_CELL_ZOOM = 15;
/** With a filter there are fewer, so the squares are larger: up to a whole city. */
export const MIN_FILTERED_ZOOM = 10;
export const MAX_FILTERED_ZOOM = 13;

const PROVIDER = "amazon_location";
const MAX_RESTAURANTS = 300;

const cell_key = ({ zoom, x, y }: MapCell, named?: NamedFilter) =>
    `restaurant_search:${zoom}:${x}:${y}${named ? `:${named.key}` : ""}`;

export const is_valid_cell = ({ zoom, x, y }: MapCell, filtered: boolean): boolean =>
    [zoom, x, y].every(Number.isInteger)
    && zoom >= (filtered ? MIN_FILTERED_ZOOM : MIN_CELL_ZOOM)
    && zoom <= (filtered ? MAX_FILTERED_ZOOM : MAX_CELL_ZOOM)
    && x >= 0 && x < 2 ** zoom
    && y >= 0 && y < 2 ** zoom;

export const cell_bounds = ({ zoom, x, y }: MapCell): Bounds => {
    const size = 2 ** zoom;
    const longitude = (at: number) => at / size * 360 - 180;
    const latitude = (at: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * at / size))) * 180 / Math.PI;
    return { west: longitude(x), east: longitude(x + 1), north: latitude(y), south: latitude(y + 1) };
};

const FOUND = `
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS found (
        place_id text, name text, cuisine text, latitude float8, longitude float8, phone text, website text
    )`;

/** Saves what a search found, and gives their ids by place id. */
const save = async (found: FoundRestaurant[]): Promise<Map<string, number>> => {
    const unique = [...new Map(found.map((r) => [r.place_id, r])).values()];
    const rows = JSON.stringify(unique);

    const client = await db.connect();
    try {
        await client.query("BEGIN");
        // One save at a time, or the same new place could be added twice
        await client.query("SELECT pg_advisory_xact_lock(hashtext('restaurant_search'))");

        // What we wrote ourselves stays: only what is empty gets filled in
        await client.query(
            `WITH found AS (${FOUND})
             UPDATE restaurant r SET
                name = f.name,
                latitude = f.latitude,
                longitude = f.longitude,
                cuisine = COALESCE(r.cuisine, f.cuisine),
                phone = COALESCE(f.phone, r.phone),
                website = COALESCE(f.website, r.website),
                updated_at = now()
             FROM found f
             JOIN restaurant_external_source s ON s.provider = $2 AND s.provider_place_id = f.place_id
             WHERE r.id = s.restaurant_id`,
            [rows, PROVIDER]
        );
        await client.query(
            `UPDATE restaurant_external_source SET last_verified_at = now()
             WHERE provider = $2
               AND provider_place_id IN (SELECT r->>'place_id' FROM jsonb_array_elements($1::jsonb) r)`,
            [rows, PROVIDER]
        );

        // The ids are taken first, to know which restaurant belongs to which place
        await client.query(
            `WITH found AS (${FOUND}),
             fresh AS MATERIALIZED (
                SELECT nextval(pg_get_serial_sequence('restaurant', 'id')) AS id, f.*
                FROM found f
                WHERE NOT EXISTS (
                    SELECT 1 FROM restaurant_external_source s
                    WHERE s.provider = $2 AND s.provider_place_id = f.place_id
                )
             ),
             added AS (
                INSERT INTO restaurant (id, name, cuisine, latitude, longitude, phone, website)
                OVERRIDING SYSTEM VALUE
                SELECT id, name, cuisine, latitude, longitude, phone, website FROM fresh
             )
             INSERT INTO restaurant_external_source (restaurant_id, provider, provider_place_id, last_verified_at)
             SELECT id, $2, place_id, now() FROM fresh`,
            [rows, PROVIDER]
        );

        const ids = await client.query(
            `SELECT provider_place_id, restaurant_id FROM restaurant_external_source
             WHERE provider = $1 AND provider_place_id = ANY($2::text[])`,
            [PROVIDER, unique.map((r) => r.place_id)]
        );
        await client.query("COMMIT");
        return new Map(ids.rows.map((row: any) => [row.provider_place_id, Number(row.restaurant_id)]));
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
};

const search = async (cell: MapCell, named?: NamedFilter): Promise<number[]> => {
    const found = await find_restaurants(cell_bounds(cell), named?.filter);
    const ids = found.length ? await save(found) : new Map<string, number>();
    await save_extras(new Map(found.map((r) => [ids.get(r.place_id)!, r])));

    const hits = [...new Set(ids.values())];
    await redis.set(cell_key(cell, named), JSON.stringify(hits), { EX: CACHE_SECONDS });
    return hits;
};

// People who look at the same new square at once share one search
const searching = new Map<string, Promise<number[]>>();

const get_hits = async (cell: MapCell, named?: NamedFilter): Promise<number[]> => {
    // Without the cache every look at the map would be paid for
    if (!redis.isReady) throw new Error("redis_not_ready");

    const key = cell_key(cell, named);
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached);

    let running = searching.get(key);
    if (!running) {
        running = search(cell, named).finally(() => searching.delete(key));
        searching.set(key, running);
    }
    return running;
};

/** The restaurants in a square of the map that match all of these filters. */
export const get_filtered_restaurants = async (cell: MapCell, filters: NamedFilter[]): Promise<MapRestaurant[]> => {
    const [first, ...others] = await Promise.all(filters.map((named) => get_hits(cell, named)));
    const hits = first.filter((id) => others.every((other) => other.includes(id)));
    if (!hits.length) return [];

    const { rows } = await db.query(
        `SELECT ${RESTAURANT_COLUMNS} FROM restaurant r WHERE r.is_active AND r.id = ANY($1::bigint[])`,
        [hits]
    );
    return with_extras(rows.map(toRestaurant));
};

/**
 * The restaurants in a square of the map. Amazon is only asked when nobody looked there lately.
 * When that fails, these are the ones that were saved before.
 */
export const get_map_restaurants = async (cell: MapCell): Promise<MapRestaurant[]> => {
    let hits: number[] = [];
    let failed: unknown = null;
    try {
        hits = await get_hits(cell);
    } catch (err) {
        failed = err;
        console.error("[Restaurant] search failed:", err);
    }

    // The saved ones too: closer up more were found here, and we may have added some
    const { west, south, east, north } = cell_bounds(cell);
    const { rows } = await db.query(
        `SELECT ${RESTAURANT_COLUMNS}
         FROM restaurant r
         WHERE r.is_active
           AND r.latitude >= $1 AND r.latitude < $2
           AND r.longitude >= $3 AND r.longitude < $4
         ORDER BY (r.id = ANY($5::bigint[])) DESC, r.id
         LIMIT $6`,
        [south, north, west, east, hits, MAX_RESTAURANTS]
    );
    if (failed && !rows.length) throw failed;
    return with_extras(rows.map(toRestaurant));
};
