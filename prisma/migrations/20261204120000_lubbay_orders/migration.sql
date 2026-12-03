-- AlterTable
ALTER TABLE `LubBayBatch` MODIFY `unitCost` DECIMAL(18, 4) NULL;

-- AlterTable
ALTER TABLE `LubBayReceipt` ADD COLUMN `deliveredAt` DATETIME(3) NULL,
    ADD COLUMN `deliveredBy` VARCHAR(191) NULL,
    MODIFY `receivedDate` DATE NULL,
    MODIFY `status` ENUM('draft', 'approved', 'cancelled', 'delivered') NOT NULL DEFAULT 'draft';

-- AlterTable
ALTER TABLE `LubBayReceiptLine` ADD COLUMN `unitPrice` DECIMAL(18, 2) NULL,
    MODIFY `unitCost` DECIMAL(18, 4) NULL;

-- CreateTable
CREATE TABLE `LubBayOrderPrice` (
    `id` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `price` DECIMAL(18, 2) NOT NULL,
    `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `LubBayOrderPrice_itemUnitId_status_idx`(`itemUnitId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `LubBayReceipt` ADD CONSTRAINT `LubBayReceipt_deliveredBy_fkey` FOREIGN KEY (`deliveredBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayOrderPrice` ADD CONSTRAINT `LubBayOrderPrice_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayOrderPrice` ADD CONSTRAINT `LubBayOrderPrice_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

