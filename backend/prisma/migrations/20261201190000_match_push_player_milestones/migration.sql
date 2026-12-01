-- Per-player milestone keys already pushed (fifty / hundred / fivefer), JSON string[].
ALTER TABLE `match_push_alerts`
    ADD COLUMN `milestones_sent` JSON NOT NULL DEFAULT (JSON_ARRAY());
