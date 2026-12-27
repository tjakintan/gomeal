-- Lets chefnex_feedback hold recipe (generation) feedback next to image analysis feedback.
-- Only adds things, so the server version from before this change keeps working.
-- Run this BEFORE deploying the code that uses it.
BEGIN;

ALTER TABLE chefnex_feedback
    ADD COLUMN kind  varchar(20) NOT NULL DEFAULT 'image_analysis'
        CONSTRAINT chefnex_feedback_kind_check CHECK (kind IN ('image_analysis', 'generation')),
    -- Generation only: the part of the recipe that was rated, or 'all'.
    ADD COLUMN field varchar(20)
        CONSTRAINT chefnex_feedback_field_check CHECK (field IN
            ('all', 'ingredients', 'steps', 'dietary', 'nutrition', 'description')),
    ADD CONSTRAINT chefnex_feedback_kind_field_check
        CHECK ((kind = 'generation') = (field IS NOT NULL));

ALTER TABLE chefnex_feedback DROP CONSTRAINT chefnex_feedback_reason_check;
ALTER TABLE chefnex_feedback ADD CONSTRAINT chefnex_feedback_reason_check CHECK (reason IN (
    'wrong_item', 'wrong_box', 'wrong_ingredients', 'missing_item',  -- image analysis
    'wrong_dish', 'inaccurate', 'incomplete', 'unsafe',              -- generation
    'other'));

-- chefnex_feedback_unique_vote does not cover rows without an item_id, because NULLs
-- count as different. For generation, frame_id holds the generation id.
CREATE UNIQUE INDEX chefnex_feedback_unique_vote_no_item
    ON chefnex_feedback (user_sub, frame_id, field) NULLS NOT DISTINCT
    WHERE item_id IS NULL;

CREATE OR REPLACE VIEW chefnex_label_stats AS
SELECT label,
       count(*) AS n,
       avg((rating = -1)::integer) AS down_rate,
       count(DISTINCT user_sub) AS users
FROM chefnex_feedback
WHERE created_at > now() - interval '90 days'
  AND kind = 'image_analysis'
GROUP BY label;

COMMIT;
