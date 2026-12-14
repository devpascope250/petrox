-- Non-cash money a forecourt took in a day, one total per payment mode (old tbl_nozzle_trans rows with no client).
-- CreateTable
CREATE TABLE `StationTaking` (
    `id` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `dateOn` DATE NOT NULL,
    `shiftId` VARCHAR(191) NULL,
    `accountId` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `payerName` VARCHAR(191) NULL,
    `payerBank` VARCHAR(191) NULL,
    `reference` VARCHAR(191) NULL,
    `note` TEXT NULL,
    `status` ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
    `decidedBy` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `recordedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `StationTaking_siteId_dateOn_idx`(`siteId`, `dateOn`),
    INDEX `StationTaking_accountId_idx`(`accountId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StationTaking` ADD CONSTRAINT `StationTaking_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationTaking` ADD CONSTRAINT `StationTaking_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `TblShiftSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationTaking` ADD CONSTRAINT `StationTaking_accountId_fkey` FOREIGN KEY (`accountId`) REFERENCES `CompanyAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationTaking` ADD CONSTRAINT `StationTaking_decidedBy_fkey` FOREIGN KEY (`decidedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StationTaking` ADD CONSTRAINT `StationTaking_recordedBy_fkey` FOREIGN KEY (`recordedBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

