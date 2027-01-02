-- Mute a chat for 1, 8 or 24 hours. Run this BEFORE deploying the server.
-- It only adds a column, so the code that is live now keeps working with it.
--
-- To undo, after the old code is back (timed mutes then stay on until changed):
--   ALTER TABLE conversation_participants DROP COLUMN muted_until;

-- When is_muted ends. null: until they change it.
ALTER TABLE conversation_participants
    ADD COLUMN IF NOT EXISTS muted_until timestamptz;
