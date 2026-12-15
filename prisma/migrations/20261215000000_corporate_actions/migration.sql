-- AlterTable
ALTER TABLE `instruments` ADD COLUMN `corporate_actions_synced_at` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `corporate_actions` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `instrument_id` INTEGER NOT NULL,
    `nepse_action_id` INTEGER NOT NULL,
    `kind` ENUM('BONUS', 'RIGHT') NOT NULL,
    `status` VARCHAR(40) NOT NULL,
    `bonus_percent` DECIMAL(12, 6) NULL,
    `right_percent` DECIMAL(12, 6) NULL,
    `right_price` DECIMAL(14, 4) NULL,
    `cash_dividend` DECIMAL(12, 6) NULL,
    `ratio_num` INTEGER NULL,
    `ratio_den` INTEGER NULL,
    `fiscal_year` VARCHAR(20) NULL,
    `submitted_at` DATETIME(3) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `corporate_actions_nepse_action_id_key`(`nepse_action_id`),
    INDEX `corporate_actions_instrument_id_submitted_at_idx`(`instrument_id`, `submitted_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `corporate_actions` ADD CONSTRAINT `corporate_actions_instrument_id_fkey` FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

