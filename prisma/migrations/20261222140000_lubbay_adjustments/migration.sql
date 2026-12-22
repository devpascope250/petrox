-- AlterTable
ALTER TABLE `LubBayBatch` MODIFY `origin` ENUM('receipt', 'packOpen', 'count', 'adjustment') NOT NULL DEFAULT 'receipt';

-- AlterTable
ALTER TABLE `LubBayStockMove` ADD COLUMN `adjustmentId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('receipt', 'transferOut', 'transferIn', 'transferShort', 'transferReturn', 'sale', 'saleReturn', 'countAdjust', 'packOpenOut', 'packOpenIn', 'returnOut', 'returnIn', 'returnShort', 'adjustIn', 'adjustOut') NOT NULL;


-- CreateTable
CREATE TABLE `LubBayAdjustment` (
    `id` VARCHAR(191) NOT NULL,
    `adjustmentNo` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `direction` ENUM('in', 'out') NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `baseQuantity` DECIMAL(18, 2) NOT NULL,
    `unitCost` DECIMAL(18, 2) NULL,
    `expirationDate` DATE NULL,
    `lotNumber` VARCHAR(191) NULL,
    `reason` TEXT NOT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `LubBayAdjustment_adjustmentNo_key`(`adjustmentNo`),
    INDEX `LubBayAdjustment_siteId_createdAt_idx`(`siteId`, `createdAt`),
    INDEX `LubBayAdjustment_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_adjustmentId_fkey` FOREIGN KEY (`adjustmentId`) REFERENCES `LubBayAdjustment`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayAdjustment` ADD CONSTRAINT `LubBayAdjustment_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayAdjustment` ADD CONSTRAINT `LubBayAdjustment_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayAdjustment` ADD CONSTRAINT `LubBayAdjustment_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayAdjustment` ADD CONSTRAINT `LubBayAdjustment_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

