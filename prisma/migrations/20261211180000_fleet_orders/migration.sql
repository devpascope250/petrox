-- AlterTable
ALTER TABLE `GeneralTransaction` ADD COLUMN `fleetOrderLineId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `FleetOrder` (
    `id` VARCHAR(191) NOT NULL,
    `orderNo` VARCHAR(64) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `cardId` BIGINT NOT NULL,
    `siteId` VARCHAR(191) NULL,
    `validUntil` DATE NULL,
    `note` TEXT NULL,
    `documentUrl` VARCHAR(512) NULL,
    `status` ENUM('pending', 'approved', 'fulfilled', 'cancelled') NOT NULL DEFAULT 'pending',
    `createdBy` VARCHAR(191) NOT NULL,
    `approvedBy` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,
    `fulfilledAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `FleetOrder_orderNo_key`(`orderNo`),
    INDEX `FleetOrder_clientId_status_idx`(`clientId`, `status`),
    INDEX `FleetOrder_cardId_status_idx`(`cardId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FleetOrderLine` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `plateNo` VARCHAR(50) NOT NULL,
    `quantity` DECIMAL(12, 2) NOT NULL,
    `served` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `isFullTank` BOOLEAN NOT NULL DEFAULT false,
    `tankCapacity` DECIMAL(12, 2) NULL,
    `status` ENUM('waiting', 'served', 'partial', 'cancelled') NOT NULL DEFAULT 'waiting',
    `firstServedAt` DATETIME(3) NULL,
    `lastServedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `FleetOrderLine_plateNo_idx`(`plateNo`),
    UNIQUE INDEX `FleetOrderLine_orderId_plateNo_key`(`orderId`, `plateNo`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FleetOrderFill` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `lineId` VARCHAR(191) NOT NULL,
    `transactionId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(12, 2) NOT NULL,
    `balanceBefore` DECIMAL(12, 2) NOT NULL,
    `balanceAfter` DECIMAL(12, 2) NOT NULL,
    `siteId` VARCHAR(191) NULL,
    `servedBy` VARCHAR(191) NULL,
    `servedAt` DATETIME(3) NOT NULL,
    `note` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `FleetOrderFill_transactionId_key`(`transactionId`),
    INDEX `FleetOrderFill_lineId_idx`(`lineId`),
    INDEX `FleetOrderFill_orderId_idx`(`orderId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `GeneralTransaction` ADD CONSTRAINT `GeneralTransaction_fleetOrderLineId_fkey` FOREIGN KEY (`fleetOrderLineId`) REFERENCES `FleetOrderLine`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrder` ADD CONSTRAINT `FleetOrder_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrder` ADD CONSTRAINT `FleetOrder_cardId_fkey` FOREIGN KEY (`cardId`) REFERENCES `Card`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrder` ADD CONSTRAINT `FleetOrder_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrder` ADD CONSTRAINT `FleetOrder_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrder` ADD CONSTRAINT `FleetOrder_approvedBy_fkey` FOREIGN KEY (`approvedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrder` ADD CONSTRAINT `FleetOrder_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrderLine` ADD CONSTRAINT `FleetOrderLine_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `FleetOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrderFill` ADD CONSTRAINT `FleetOrderFill_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `FleetOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrderFill` ADD CONSTRAINT `FleetOrderFill_lineId_fkey` FOREIGN KEY (`lineId`) REFERENCES `FleetOrderLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrderFill` ADD CONSTRAINT `FleetOrderFill_transactionId_fkey` FOREIGN KEY (`transactionId`) REFERENCES `GeneralTransaction`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrderFill` ADD CONSTRAINT `FleetOrderFill_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FleetOrderFill` ADD CONSTRAINT `FleetOrderFill_servedBy_fkey` FOREIGN KEY (`servedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

