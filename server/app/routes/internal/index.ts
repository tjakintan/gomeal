import express from "express";
import { updateVideoStatus } from "./video";
import { handleRejection } from "./moderation";

const internal_router = express.Router();

internal_router.post("/video-status", async (req, res) => {
    const result = await updateVideoStatus(
        req.headers["x-internal-secret"],
        req.body
    );

    return res.status(result.status).json(result.body);
});

internal_router.post("/moderation/rejected", async (req, res) => {
    const result = await handleRejection(req.headers.authorization, req.body);

    return res.status(result.status).json(result.body);
});

export default internal_router;