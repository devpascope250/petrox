-- AlterTable
ALTER TABLE `Client` ADD COLUMN `creditBlockReason` TEXT NULL,
    ADD COLUMN `creditBlockedAt` DATETIME(3) NULL,
    ADD COLUMN `creditUnblockNote` TEXT NULL,
    ADD COLUMN `creditUnblockedAt` DATETIME(3) NULL,
    ADD COLUMN `creditUnblockedBy` VARCHAR(191) NULL;

