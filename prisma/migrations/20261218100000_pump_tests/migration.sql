-- Pump tests: fuel drawn through a nozzle to check the meter and poured back (old site_transfers type test_pump).

-- CreateTable
CREATE TABLE `PumpTest` (
    `id` VARCHAR(191) NOT NULL,
    `testNo` VARCHAR(32) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `pumpIndexId` VARCHAR(191) NULL,
    `pumpId` VARCHAR(191) NOT NULL,
    `nozzleId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `shiftSiteId` VARCHAR(191) NULL,
    `dateOn` DATE NOT NULL,
    `attendantId` VARCHAR(191) NULL,
    `litres` DECIMAL(18, 2) NOT NULL,
    `unitPrice` DECIMAL(18, 2) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `documentUrl` VARCHAR(512) NULL,
    `note` TEXT NULL,
    `status` ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `decidedBy` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `decisionNote` TEXT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `PumpTest_testNo_key`(`testNo`),
    INDEX `PumpTest_siteId_dateOn_idx`(`siteId`, `dateOn`),
    INDEX `PumpTest_pumpIndexId_idx`(`pumpIndexId`),
    INDEX `PumpTest_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_pumpIndexId_fkey` FOREIGN KEY (`pumpIndexId`) REFERENCES `PumpIndex`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_pumpId_fkey` FOREIGN KEY (`pumpId`) REFERENCES `TblPump`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_nozzleId_fkey` FOREIGN KEY (`nozzleId`) REFERENCES `TblNozzle`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_shiftSiteId_fkey` FOREIGN KEY (`shiftSiteId`) REFERENCES `TblShiftSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_attendantId_fkey` FOREIGN KEY (`attendantId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PumpTest` ADD CONSTRAINT `PumpTest_decidedBy_fkey` FOREIGN KEY (`decidedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

