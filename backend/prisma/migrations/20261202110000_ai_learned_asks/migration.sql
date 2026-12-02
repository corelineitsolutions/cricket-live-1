-- Auto-learned Ask answers / tool plans (replay on repeat questions).
CREATE TABLE `ai_learned_asks` (
    `id` VARCHAR(191) NOT NULL,
    `fingerprint` VARCHAR(400) NOT NULL,
    `sample_question` VARCHAR(500) NOT NULL,
    `language` VARCHAR(8) NOT NULL,
    `fixed_answer` VARCHAR(2000) NULL,
    `tool_plan` JSON NULL,
    `source` VARCHAR(16) NOT NULL,
    `hit_count` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ai_learned_asks_fingerprint_key`(`fingerprint`),
    INDEX `ai_learned_asks_updated_at_idx`(`updated_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
