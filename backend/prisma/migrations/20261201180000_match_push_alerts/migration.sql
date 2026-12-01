-- Auto match push toggles (admin Notifications → per-match on/off).
CREATE TABLE `match_push_alerts` (
    `id` VARCHAR(191) NOT NULL,
    `match_id` INTEGER NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `toss_handled` BOOLEAN NOT NULL DEFAULT false,
    `chase_handled` BOOLEAN NOT NULL DEFAULT false,
    `result_handled` BOOLEAN NOT NULL DEFAULT false,
    `last_toss_text` VARCHAR(500) NULL,
    `last_chase_text` VARCHAR(500) NULL,
    `last_result_text` VARCHAR(500) NULL,
    `team_a` VARCHAR(120) NULL,
    `team_b` VARCHAR(120) NULL,
    `match_status` VARCHAR(40) NULL,
    `series` VARCHAR(191) NULL,
    `enabled_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `match_push_alerts_match_id_key`(`match_id`),
    INDEX `match_push_alerts_enabled_idx`(`enabled`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
