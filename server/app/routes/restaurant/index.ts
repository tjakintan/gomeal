import express from "express";
import rateLimit from "express-rate-limit";
import { AuthenticatedRequest, authenticate } from "@/middleware/authenticate";
import { add_favorite, get_favorites, remove_favorite } from "./favorite";
import { get_restaurant } from "./restaurant";
import { get_filter } from "./filters";
import { is_valid_rating, set_rating } from "./rating";
import { get_filtered_restaurants, get_map_restaurants, is_valid_cell } from "./search";

const restaurant_router = express.Router();
restaurant_router.use(authenticate);

// A new square is a paid search, so nobody gets to walk over the whole map
const mapLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    keyGenerator: (req) => (req as AuthenticatedRequest).user!.sub,
    message: { error: "too_many_request" },
});

const get_id = (value: unknown): number | null => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** The restaurants in one square of the map. ?type= and ?cuisine= are keys of FILTERS. */
restaurant_router.get("/map/:zoom/:x/:y", mapLimit, async (req: AuthenticatedRequest, res) => {
    const cell = {
        zoom: Number(req.params.zoom),
        x: Number(req.params.x),
        y: Number(req.params.y),
    };
    const asked = [get_filter("type", req.query.type), get_filter("cuisine", req.query.cuisine)];
    if (asked.includes(null)) return res.status(400).json({ error: "invalid_filter" });

    const filters = asked.filter((filter) => !!filter);
    if (!is_valid_cell(cell, filters.length > 0)) return res.status(400).json({ error: "invalid_cell" });

    try {
        const restaurants = filters.length
            ? await get_filtered_restaurants(cell, filters)
            : await get_map_restaurants(cell);
        res.status(200).json({ restaurants });
    } catch (err) {
        console.error("[Restaurant] could not search the map:", err);
        res.status(500).json({ error: "failed_to_fetch_restaurants" });
    }
});

restaurant_router.get("/favorites", async (req: AuthenticatedRequest, res) => {
    try {
        res.status(200).json({ restaurants: await get_favorites(req.user!.sub) });
    } catch (err) {
        console.error("[Restaurant] favorites failed:", err);
        res.status(500).json({ error: "failed_to_fetch_favorites" });
    }
});

restaurant_router.get("/:id", async (req: AuthenticatedRequest, res) => {
    const id = get_id(req.params.id);
    if (!id) return res.status(400).json({ error: "invalid_restaurant" });

    try {
        const restaurant = await get_restaurant(id, req.user!.sub);
        if (!restaurant) return res.status(404).json({ error: "restaurant_not_found" });
        res.status(200).json(restaurant);
    } catch (err) {
        console.error("[Restaurant] could not get it:", err);
        res.status(500).json({ error: "failed_to_fetch_restaurant" });
    }
});

restaurant_router.put("/:id/favorite", async (req: AuthenticatedRequest, res) => {
    const id = get_id(req.params.id);
    if (!id) return res.status(400).json({ error: "invalid_restaurant" });

    try {
        const added = await add_favorite(id, req.user!.sub);
        if (!added) return res.status(404).json({ error: "restaurant_not_found" });
        res.status(200).json({ success: true });
    } catch (err) {
        console.error("[Restaurant] could not add the favorite:", err);
        res.status(500).json({ error: "failed_to_add_favorite" });
    }
});

restaurant_router.delete("/:id/favorite", async (req: AuthenticatedRequest, res) => {
    const id = get_id(req.params.id);
    if (!id) return res.status(400).json({ error: "invalid_restaurant" });

    try {
        await remove_favorite(id, req.user!.sub);
        res.status(200).json({ success: true });
    } catch (err) {
        console.error("[Restaurant] could not remove the favorite:", err);
        res.status(500).json({ error: "failed_to_remove_favorite" });
    }
});

/** { rating } from 1 to 5, or null to take it back. */
restaurant_router.put("/:id/rating", async (req: AuthenticatedRequest, res) => {
    const id = get_id(req.params.id);
    const rating = req.body?.rating;
    if (!id) return res.status(400).json({ error: "invalid_restaurant" });
    if (!is_valid_rating(rating)) return res.status(400).json({ error: "invalid_rating" });

    try {
        const rated = await set_rating(id, req.user!.sub, rating);
        if (!rated) return res.status(404).json({ error: "restaurant_not_found" });
        res.status(200).json(await get_restaurant(id, req.user!.sub));
    } catch (err) {
        console.error("[Restaurant] could not save the rating:", err);
        res.status(500).json({ error: "failed_to_rate" });
    }
});

export default restaurant_router;
