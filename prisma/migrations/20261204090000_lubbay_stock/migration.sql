-- CreateTable
CREATE TABLE `ModuleApprover` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER') NOT NULL,
    `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
    `createdBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ModuleApprover_type_status_idx`(`type`, `status`),
    UNIQUE INDEX `ModuleApprover_userId_type_key`(`userId`, `type`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayReceipt` (
    `id` VARCHAR(191) NOT NULL,
    `receiptNo` VARCHAR(191) NOT NULL,
    `type` ENUM('opening', 'supplier') NOT NULL,
    `supplierId` VARCHAR(191) NULL,
    `reference` VARCHAR(191) NULL,
    `receivedDate` DATE NOT NULL,
    `note` TEXT NULL,
    `status` ENUM('draft', 'approved', 'cancelled') NOT NULL DEFAULT 'draft',
    `createdBy` VARCHAR(191) NOT NULL,
    `approvedBy` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayReceipt_receiptNo_key`(`receiptNo`),
    INDEX `LubBayReceipt_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `LubBayReceipt_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayReceiptLine` (
    `id` VARCHAR(191) NOT NULL,
    `receiptId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `baseQuantity` DECIMAL(18, 2) NOT NULL,
    `unitCost` DECIMAL(18, 2) NULL,
    `expirationDate` DATE NULL,
    `lotNumber` VARCHAR(191) NULL,

    INDEX `LubBayReceiptLine_receiptId_idx`(`receiptId`),
    INDEX `LubBayReceiptLine_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayBatch` (
    `id` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `receiptLineId` VARCHAR(191) NOT NULL,
    `expirationDate` DATE NULL,
    `unitCost` DECIMAL(18, 2) NULL,
    `received` DECIMAL(18, 2) NOT NULL,
    `onHand` DECIMAL(18, 2) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `LubBayBatch_receiptLineId_key`(`receiptLineId`),
    INDEX `LubBayBatch_itemId_expirationDate_idx`(`itemId`, `expirationDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBaySiteStock` (
    `id` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL DEFAULT 0.0,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `LubBaySiteStock_siteId_itemId_idx`(`siteId`, `itemId`),
    UNIQUE INDEX `LubBaySiteStock_siteId_batchId_key`(`siteId`, `batchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayTransfer` (
    `id` VARCHAR(191) NOT NULL,
    `transferNo` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `note` TEXT NULL,
    `status` ENUM('pending', 'approved', 'received', 'cancelled') NOT NULL DEFAULT 'pending',
    `createdBy` VARCHAR(191) NOT NULL,
    `approvedBy` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `receivedBy` VARCHAR(191) NULL,
    `receivedAt` DATETIME(3) NULL,
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayTransfer_transferNo_key`(`transferNo`),
    INDEX `LubBayTransfer_siteId_status_idx`(`siteId`, `status`),
    INDEX `LubBayTransfer_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `LubBayTransfer_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayTransferLine` (
    `id` VARCHAR(191) NOT NULL,
    `transferId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `baseQuantity` DECIMAL(18, 2) NOT NULL,
    `receivedQuantity` DECIMAL(18, 2) NULL,

    INDEX `LubBayTransferLine_transferId_idx`(`transferId`),
    INDEX `LubBayTransferLine_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayTransferPick` (
    `id` VARCHAR(191) NOT NULL,
    `lineId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `received` DECIMAL(18, 2) NULL,

    INDEX `LubBayTransferPick_lineId_idx`(`lineId`),
    INDEX `LubBayTransferPick_batchId_idx`(`batchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayStockMove` (
    `id` VARCHAR(191) NOT NULL,
    `level` ENUM('central', 'site') NOT NULL,
    `siteId` VARCHAR(191) NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `kind` ENUM('receipt', 'transferOut', 'transferIn', 'transferShort', 'transferReturn') NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `receiptId` VARCHAR(191) NULL,
    `transferId` VARCHAR(191) NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `LubBayStockMove_level_itemId_createdAt_idx`(`level`, `itemId`, `createdAt`),
    INDEX `LubBayStockMove_siteId_itemId_createdAt_idx`(`siteId`, `itemId`, `createdAt`),
    INDEX `LubBayStockMove_batchId_idx`(`batchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ModuleApprover` ADD CONSTRAINT `ModuleApprover_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ModuleApprover` ADD CONSTRAINT `ModuleApprover_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayReceipt` ADD CONSTRAINT `LubBayReceipt_supplierId_fkey` FOREIGN KEY (`supplierId`) REFERENCES `Supplier`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayReceipt` ADD CONSTRAINT `LubBayReceipt_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayReceipt` ADD CONSTRAINT `LubBayReceipt_approvedBy_fkey` FOREIGN KEY (`approvedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayReceiptLine` ADD CONSTRAINT `LubBayReceiptLine_receiptId_fkey` FOREIGN KEY (`receiptId`) REFERENCES `LubBayReceipt`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayReceiptLine` ADD CONSTRAINT `LubBayReceiptLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayReceiptLine` ADD CONSTRAINT `LubBayReceiptLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayBatch` ADD CONSTRAINT `LubBayBatch_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayBatch` ADD CONSTRAINT `LubBayBatch_receiptLineId_fkey` FOREIGN KEY (`receiptLineId`) REFERENCES `LubBayReceiptLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySiteStock` ADD CONSTRAINT `LubBaySiteStock_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySiteStock` ADD CONSTRAINT `LubBaySiteStock_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBaySiteStock` ADD CONSTRAINT `LubBaySiteStock_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransfer` ADD CONSTRAINT `LubBayTransfer_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransfer` ADD CONSTRAINT `LubBayTransfer_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransfer` ADD CONSTRAINT `LubBayTransfer_approvedBy_fkey` FOREIGN KEY (`approvedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransfer` ADD CONSTRAINT `LubBayTransfer_receivedBy_fkey` FOREIGN KEY (`receivedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransfer` ADD CONSTRAINT `LubBayTransfer_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferLine` ADD CONSTRAINT `LubBayTransferLine_transferId_fkey` FOREIGN KEY (`transferId`) REFERENCES `LubBayTransfer`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferLine` ADD CONSTRAINT `LubBayTransferLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferLine` ADD CONSTRAINT `LubBayTransferLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferPick` ADD CONSTRAINT `LubBayTransferPick_lineId_fkey` FOREIGN KEY (`lineId`) REFERENCES `LubBayTransferLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferPick` ADD CONSTRAINT `LubBayTransferPick_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_receiptId_fkey` FOREIGN KEY (`receiptId`) REFERENCES `LubBayReceipt`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_transferId_fkey` FOREIGN KEY (`transferId`) REFERENCES `LubBayTransfer`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

