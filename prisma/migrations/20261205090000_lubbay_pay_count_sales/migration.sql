-- Pay PO, Stock Evaluation (counts), bay sales, and batches that do not come
-- from a receipt line: a pack opened at a site, or stock found by a count.

-- DropForeignKey
ALTER TABLE `LubBayBatch` DROP FOREIGN KEY `LubBayBatch_receiptLineId_fkey`;

-- AlterTable
ALTER TABLE `Item` ADD COLUMN `isService` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `LubBayBatch` ADD COLUMN `lotNumber` VARCHAR(191) NULL,
    ADD COLUMN `origin` ENUM('receipt', 'packOpen', 'count') NOT NULL DEFAULT 'receipt',
    ADD COLUMN `parentBatchId` VARCHAR(191) NULL,
    ADD COLUMN `reference` VARCHAR(191) NOT NULL DEFAULT '',
    MODIFY `receiptLineId` VARCHAR(191) NULL;

-- Existing batches all came from a delivered line: name them by it.
UPDATE `LubBayBatch` b
JOIN `LubBayReceiptLine` l ON l.`id` = b.`receiptLineId`
JOIN `LubBayReceipt` r ON r.`id` = l.`receiptId`
SET b.`reference` = r.`receiptNo`, b.`lotNumber` = l.`lotNumber`;

-- AlterTable
ALTER TABLE `LubBayStockMove` ADD COLUMN `countId` VARCHAR(191) NULL,
    ADD COLUMN `saleId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('receipt', 'transferOut', 'transferIn', 'transferShort', 'transferReturn', 'sale', 'saleReturn', 'countAdjust', 'packOpenOut', 'packOpenIn') NOT NULL;

-- AlterTable
ALTER TABLE `ModuleApprover` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE') NOT NULL;

-- CreateTable
CREATE TABLE `LubBayPoPayment` (
    `id` VARCHAR(191) NOT NULL,
    `receiptId` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `paidOn` DATE NOT NULL,
    `accountId` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(191) NULL,
    `note` TEXT NULL,
    `status` ENUM('active', 'cancelled') NOT NULL DEFAULT 'active',
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,

    INDEX `LubBayPoPayment_receiptId_status_idx`(`receiptId`, `status`),
    INDEX `LubBayPoPayment_paidOn_idx`(`paidOn`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayCount` (
    `id` VARCHAR(191) NOT NULL,
    `countNo` VARCHAR(191) NOT NULL,
    `level` ENUM('central', 'site') NOT NULL,
    `siteId` VARCHAR(191) NULL,
    `countDate` DATE NOT NULL,
    `note` TEXT NULL,
    `status` ENUM('draft', 'approved', 'cancelled') NOT NULL DEFAULT 'draft',
    `createdBy` VARCHAR(191) NOT NULL,
    `approvedBy` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayCount_countNo_key`(`countNo`),
    INDEX `LubBayCount_level_siteId_status_idx`(`level`, `siteId`, `status`),
    INDEX `LubBayCount_countDate_idx`(`countDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayCountLine` (
    `id` VARCHAR(191) NOT NULL,
    `countId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `theory` DECIMAL(18, 2) NOT NULL,
    `physical` DECIMAL(18, 2) NOT NULL,
    `ebm` DECIMAL(18, 2) NULL,
    `comment` TEXT NULL,

    INDEX `LubBayCountLine_itemId_idx`(`itemId`),
    UNIQUE INDEX `LubBayCountLine_countId_itemUnitId_key`(`countId`, `itemUnitId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBaySale` (
    `id` VARCHAR(191) NOT NULL,
    `saleNo` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `saleDate` DATE NOT NULL,
    `clientId` VARCHAR(191) NULL,
    `customerName` VARCHAR(191) NULL,
    `plate` VARCHAR(191) NULL,
    `discount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `discountNote` VARCHAR(191) NULL,
    `total` DECIMAL(18, 2) NOT NULL,
    `note` TEXT NULL,
    `status` ENUM('draft', 'approved', 'cancelled') NOT NULL DEFAULT 'draft',
    `createdBy` VARCHAR(191) NOT NULL,
    `approvedBy` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBaySale_saleNo_key`(`saleNo`),
    INDEX `LubBaySale_siteId_saleDate_status_idx`(`siteId`, `saleDate`, `status`),
    INDEX `LubBaySale_clientId_idx`(`clientId`),
    INDEX `LubBaySale_status_createdAt_idx`(`status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBaySaleLine` (
    `id` VARCHAR(191) NOT NULL,
    `saleId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `unitPrice` DECIMAL(18, 2) NOT NULL,
    `priceFrom` VARCHAR(16) NOT NULL,
    `total` DECIMAL(18, 2) NOT NULL,
    `isService` BOOLEAN NOT NULL DEFAULT false,

    INDEX `LubBaySaleLine_saleId_idx`(`saleId`),
    INDEX `LubBaySaleLine_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBaySalePick` (
    `id` VARCHAR(191) NOT NULL,
    `lineId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,

    INDEX `LubBaySalePick_lineId_idx`(`lineId`),
    INDEX `LubBaySalePick_batchId_idx`(`batchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBaySalePayment` (
    `id` VARCHAR(191) NOT NULL,
    `saleId` VARCHAR(191) NOT NULL,
    `accountId` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `reference` VARCHAR(191) NULL,

    INDEX `LubBaySalePayment_saleId_idx`(`saleId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `LubBayBatch_parentBatchId_idx` ON `LubBayBatch`(`parentBatchId`);

-- AddForeignKey
ALTER TABLE `LubBayBatch` ADD CONSTRAINT `LubBayBatch_receiptLineId_fkey` FOREIGN KEY (`receiptLineId`) REFERENCES `LubBayReceiptLine`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayBatch` ADD CONSTRAINT `LubBayBatch_parentBatchId_fkey` FOREIGN KEY (`parentBatchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_countId_fkey` FOREIGN KEY (`countId`) REFERENCES `LubBayCount`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `LubBaySale`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayPoPayment` ADD CONSTRAINT `LubBayPoPayment_receiptId_fkey` FOREIGN KEY (`receiptId`) REFERENCES `LubBayReceipt`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayPoPayment` ADD CONSTRAINT `LubBayPoPayment_accountId_fkey` FOREIGN KEY (`accountId`) REFERENCES `CompanyAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayPoPayment` ADD CONSTRAINT `LubBayPoPayment_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayPoPayment` ADD CONSTRAINT `LubBayPoPayment_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCount` ADD CONSTRAINT `LubBayCount_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCount` ADD CONSTRAINT `LubBayCount_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCount` ADD CONSTRAINT `LubBayCount_approvedBy_fkey` FOREIGN KEY (`approvedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCount` ADD CONSTRAINT `LubBayCount_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCountLine` ADD CONSTRAINT `LubBayCountLine_countId_fkey` FOREIGN KEY (`countId`) REFERENCES `LubBayCount`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCountLine` ADD CONSTRAINT `LubBayCountLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayCountLine` ADD CONSTRAINT `LubBayCountLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySale` ADD CONSTRAINT `LubBaySale_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySale` ADD CONSTRAINT `LubBaySale_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySale` ADD CONSTRAINT `LubBaySale_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySale` ADD CONSTRAINT `LubBaySale_approvedBy_fkey` FOREIGN KEY (`approvedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySale` ADD CONSTRAINT `LubBaySale_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySaleLine` ADD CONSTRAINT `LubBaySaleLine_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `LubBaySale`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySaleLine` ADD CONSTRAINT `LubBaySaleLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySaleLine` ADD CONSTRAINT `LubBaySaleLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySalePick` ADD CONSTRAINT `LubBaySalePick_lineId_fkey` FOREIGN KEY (`lineId`) REFERENCES `LubBaySaleLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySalePick` ADD CONSTRAINT `LubBaySalePick_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySalePayment` ADD CONSTRAINT `LubBaySalePayment_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `LubBaySale`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySalePayment` ADD CONSTRAINT `LubBaySalePayment_accountId_fkey` FOREIGN KEY (`accountId`) REFERENCES `CompanyAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

