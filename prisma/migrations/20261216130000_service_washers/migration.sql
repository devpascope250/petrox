-- AlterTable
ALTER TABLE `LubBaySaleLine` ADD COLUMN `washerShare` DECIMAL(18, 2) NULL;

-- CreateTable
CREATE TABLE `LubBaySaleWasher` (
    `id` VARCHAR(191) NOT NULL,
    `lineId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,

    INDEX `LubBaySaleWasher_userId_idx`(`userId`),
    UNIQUE INDEX `LubBaySaleWasher_lineId_userId_key`(`lineId`, `userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `LubBaySaleWasher` ADD CONSTRAINT `LubBaySaleWasher_lineId_fkey` FOREIGN KEY (`lineId`) REFERENCES `LubBaySaleLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySaleWasher` ADD CONSTRAINT `LubBaySaleWasher_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

