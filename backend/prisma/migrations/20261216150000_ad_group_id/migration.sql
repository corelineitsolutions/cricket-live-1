-- Link multi-placement creatives so admin can show one row and bulk on/off.
ALTER TABLE `ads` ADD COLUMN `group_id` VARCHAR(32) NULL;
CREATE INDEX `ads_group_id_idx` ON `ads`(`group_id`);
