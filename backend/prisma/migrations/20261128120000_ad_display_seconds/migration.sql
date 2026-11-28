-- How long each ad creative is shown in the app carousel before the next one (loops).
ALTER TABLE `ads` ADD COLUMN `display_seconds` INTEGER NOT NULL DEFAULT 10;
