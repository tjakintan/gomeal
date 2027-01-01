-- Group messages and message settings. Run this BEFORE deploying the server.
-- It only adds things, so the code that is live now keeps working with it.
--
-- To undo, after the old code is back (the enum values can stay):
--   DELETE FROM conversations WHERE type = 'group';
--   DROP TABLE message_setting_users, message_settings;
--   DROP INDEX idx_messages_conversation_latest;
--   ALTER TABLE conversation_participants
--       DROP COLUMN nickname, DROP COLUMN is_muted, DROP COLUMN added_by, DROP COLUMN missed_push_stage;
--   ALTER TABLE conversations DROP COLUMN name, DROP COLUMN image_url;

-- These two do nothing if the values are already there. They stay outside the transaction.
ALTER TYPE conversation_type ADD VALUE IF NOT EXISTS 'group';
ALTER TYPE participant_role ADD VALUE IF NOT EXISTS 'admin';

BEGIN;

-- 1. Who can message you, and who can add you to a group.
--    No row means everyone, so nobody needs a backfill.
CREATE TABLE IF NOT EXISTS message_settings (
    user_sub       varchar(100) PRIMARY KEY REFERENCES users(sub) ON DELETE CASCADE,
    message_access varchar(10)  NOT NULL DEFAULT 'everyone'
        CHECK (message_access IN ('everyone', 'selected', 'nobody')),
    group_access   varchar(10)  NOT NULL DEFAULT 'everyone'
        CHECK (group_access IN ('everyone', 'selected', 'nobody')),
    updated_at     timestamp    NOT NULL DEFAULT now()
);

-- The people picked when a setting is 'selected'. One list per setting.
CREATE TABLE IF NOT EXISTS message_setting_users (
    user_sub    varchar(100) NOT NULL REFERENCES users(sub) ON DELETE CASCADE,
    allowed_sub varchar(100) NOT NULL REFERENCES users(sub) ON DELETE CASCADE,
    permission  varchar(10)  NOT NULL CHECK (permission IN ('message', 'group')),
    created_at  timestamp    NOT NULL DEFAULT now(),
    PRIMARY KEY (user_sub, permission, allowed_sub),
    CHECK (user_sub <> allowed_sub)
);

-- For account deletes, which look people up by allowed_sub.
CREATE INDEX IF NOT EXISTS idx_message_setting_users_allowed
    ON message_setting_users (allowed_sub);

-- 2. Group name and picture. Both stay null for direct chats.
ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS name      varchar(80),
    ADD COLUMN IF NOT EXISTS image_url text;

-- created_by was ON DELETE CASCADE: the creator deleting their account would
-- delete the whole group and everyone's messages in it.
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_created_by_fkey;
ALTER TABLE conversations
    ADD CONSTRAINT conversations_created_by_fkey
    FOREIGN KEY (created_by) REFERENCES users(sub) ON DELETE SET NULL;

-- 3. Per person, per chat.
--    nickname: what this person is called in this chat, seen by everyone in it.
--    is_muted: this person gets no pushes from this chat.
--    missed_push_stage: like messages.missed_push_stage, but a group message has
--    many receivers, so it has to be kept per person. Reset when they read.
--    Who has seen what in a group uses last_read_message_id, which already exists.
ALTER TABLE conversation_participants
    ADD COLUMN IF NOT EXISTS nickname          varchar(50),
    ADD COLUMN IF NOT EXISTS is_muted          boolean  NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS added_by          varchar(100) REFERENCES users(sub) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS missed_push_stage smallint NOT NULL DEFAULT 0;

-- 4. For unread counts (id > last_read_message_id) and the last message in the inbox.
CREATE INDEX IF NOT EXISTS idx_messages_conversation_latest
    ON messages (conversation_id, id DESC)
    WHERE status = 'active';

COMMIT;
