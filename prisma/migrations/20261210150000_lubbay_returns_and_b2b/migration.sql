-- AlterTable
ALTER TABLE `ModuleApprover` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B') NOT NULL;

-- AlterTable
ALTER TABLE `LubBayStockMove` ADD COLUMN `b2bOrderId` VARCHAR(191) NULL,
    ADD COLUMN `transferReturnId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('receipt', 'transferOut', 'transferIn', 'transferShort', 'transferReturn', 'sale', 'saleReturn', 'countAdjust', 'packOpenOut', 'packOpenIn', 'returnOut', 'returnIn', 'returnShort', 'b2bSale') NOT NULL;

-- CreateTable
CREATE TABLE `LubBayTransferReturn` (
    `id` VARCHAR(191) NOT NULL,
    `returnNo` VARCHAR(191) NOT NULL,
    `transferId` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `reason` TEXT NOT NULL,
    `status` ENUM('pending', 'sent', 'received', 'cancelled') NOT NULL DEFAULT 'pending',
    `createdBy` VARCHAR(191) NOT NULL,
    `sentBy` VARCHAR(191) NULL,
    `sentAt` DATETIME(3) NULL,
    `receivedBy` VARCHAR(191) NULL,
    `receivedAt` DATETIME(3) NULL,
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayTransferReturn_returnNo_key`(`returnNo`),
    INDEX `LubBayTransferReturn_transferId_idx`(`transferId`),
    INDEX `LubBayTransferReturn_siteId_status_idx`(`siteId`, `status`),
    INDEX `LubBayTransferReturn_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `LubBayTransferReturn_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayTransferReturnLine` (
    `id` VARCHAR(191) NOT NULL,
    `returnId` VARCHAR(191) NOT NULL,
    `transferLineId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `baseQuantity` DECIMAL(18, 2) NOT NULL,
    `reason` TEXT NULL,
    `receivedQuantity` DECIMAL(18, 2) NULL,

    INDEX `LubBayTransferReturnLine_returnId_idx`(`returnId`),
    INDEX `LubBayTransferReturnLine_transferLineId_idx`(`transferLineId`),
    INDEX `LubBayTransferReturnLine_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayTransferReturnPick` (
    `id` VARCHAR(191) NOT NULL,
    `lineId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `received` DECIMAL(18, 2) NULL,

    INDEX `LubBayTransferReturnPick_lineId_idx`(`lineId`),
    INDEX `LubBayTransferReturnPick_batchId_idx`(`batchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BClient` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `tinNumber` VARCHAR(191) NOT NULL,
    `location` VARCHAR(191) NOT NULL,
    `address` VARCHAR(191) NULL,
    `phone` VARCHAR(191) NULL,
    `email` VARCHAR(191) NULL,
    `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayB2BClient_tinNumber_key`(`tinNumber`),
    INDEX `LubBayB2BClient_name_idx`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BQuotation` (
    `id` VARCHAR(191) NOT NULL,
    `quotationNo` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `dateDone` DATE NOT NULL,
    `currencyCode` VARCHAR(191) NULL,
    `status` ENUM('draft', 'sent', 'accepted', 'rejected', 'cancelled', 'paymentConfirmed') NOT NULL DEFAULT 'draft',
    `note` TEXT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `paymentConfirmedBy` VARCHAR(191) NULL,
    `paymentConfirmedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayB2BQuotation_quotationNo_key`(`quotationNo`),
    INDEX `LubBayB2BQuotation_clientId_idx`(`clientId`),
    INDEX `LubBayB2BQuotation_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `LubBayB2BQuotation_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BQuotationLine` (
    `id` VARCHAR(191) NOT NULL,
    `quotationId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `baseQuantity` DECIMAL(18, 2) NOT NULL,
    `unitPrice` DECIMAL(18, 2) NOT NULL,
    `totalPrice` DECIMAL(18, 2) NOT NULL,

    INDEX `LubBayB2BQuotationLine_quotationId_idx`(`quotationId`),
    INDEX `LubBayB2BQuotationLine_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BPayment` (
    `id` VARCHAR(191) NOT NULL,
    `quotationId` VARCHAR(191) NOT NULL,
    `status` ENUM('recorded', 'cancelled') NOT NULL DEFAULT 'recorded',
    `modeId` VARCHAR(191) NOT NULL,
    `modeName` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `currencyCode` VARCHAR(191) NULL,
    `paidOn` DATE NOT NULL,
    `reference` VARCHAR(191) NULL,
    `proofUrl` TEXT NOT NULL,
    `note` TEXT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `cancelledBy` VARCHAR(191) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,

    INDEX `LubBayB2BPayment_quotationId_idx`(`quotationId`),
    INDEX `LubBayB2BPayment_modeId_idx`(`modeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BOrder` (
    `id` VARCHAR(191) NOT NULL,
    `orderNo` VARCHAR(191) NOT NULL,
    `quotationId` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `currencyCode` VARCHAR(191) NULL,
    `status` ENUM('pending', 'approved', 'rejected', 'cancelled') NOT NULL DEFAULT 'pending',
    `deliveredTo` VARCHAR(191) NULL,
    `vehiclePlate` VARCHAR(191) NULL,
    `note` TEXT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `decidedBy` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `decisionComment` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LubBayB2BOrder_orderNo_key`(`orderNo`),
    INDEX `LubBayB2BOrder_quotationId_idx`(`quotationId`),
    INDEX `LubBayB2BOrder_clientId_idx`(`clientId`),
    INDEX `LubBayB2BOrder_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `LubBayB2BOrder_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BOrderLine` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `itemId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,
    `factor` INTEGER NOT NULL,
    `baseQuantity` DECIMAL(18, 2) NOT NULL,
    `unitPrice` DECIMAL(18, 2) NOT NULL,
    `totalPrice` DECIMAL(18, 2) NOT NULL,

    INDEX `LubBayB2BOrderLine_orderId_idx`(`orderId`),
    INDEX `LubBayB2BOrderLine_itemId_idx`(`itemId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LubBayB2BOrderPick` (
    `id` VARCHAR(191) NOT NULL,
    `lineId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL,

    INDEX `LubBayB2BOrderPick_lineId_idx`(`lineId`),
    INDEX `LubBayB2BOrderPick_batchId_idx`(`batchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_transferReturnId_fkey` FOREIGN KEY (`transferReturnId`) REFERENCES `LubBayTransferReturn`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayStockMove` ADD CONSTRAINT `LubBayStockMove_b2bOrderId_fkey` FOREIGN KEY (`b2bOrderId`) REFERENCES `LubBayB2BOrder`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturn` ADD CONSTRAINT `LubBayTransferReturn_transferId_fkey` FOREIGN KEY (`transferId`) REFERENCES `LubBayTransfer`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturn` ADD CONSTRAINT `LubBayTransferReturn_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturn` ADD CONSTRAINT `LubBayTransferReturn_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturn` ADD CONSTRAINT `LubBayTransferReturn_sentBy_fkey` FOREIGN KEY (`sentBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturn` ADD CONSTRAINT `LubBayTransferReturn_receivedBy_fkey` FOREIGN KEY (`receivedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturn` ADD CONSTRAINT `LubBayTransferReturn_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturnLine` ADD CONSTRAINT `LubBayTransferReturnLine_returnId_fkey` FOREIGN KEY (`returnId`) REFERENCES `LubBayTransferReturn`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturnLine` ADD CONSTRAINT `LubBayTransferReturnLine_transferLineId_fkey` FOREIGN KEY (`transferLineId`) REFERENCES `LubBayTransferLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturnLine` ADD CONSTRAINT `LubBayTransferReturnLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturnLine` ADD CONSTRAINT `LubBayTransferReturnLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturnPick` ADD CONSTRAINT `LubBayTransferReturnPick_lineId_fkey` FOREIGN KEY (`lineId`) REFERENCES `LubBayTransferReturnLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayTransferReturnPick` ADD CONSTRAINT `LubBayTransferReturnPick_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BQuotation` ADD CONSTRAINT `LubBayB2BQuotation_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `LubBayB2BClient`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BQuotation` ADD CONSTRAINT `LubBayB2BQuotation_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BQuotation` ADD CONSTRAINT `LubBayB2BQuotation_paymentConfirmedBy_fkey` FOREIGN KEY (`paymentConfirmedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BQuotationLine` ADD CONSTRAINT `LubBayB2BQuotationLine_quotationId_fkey` FOREIGN KEY (`quotationId`) REFERENCES `LubBayB2BQuotation`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BQuotationLine` ADD CONSTRAINT `LubBayB2BQuotationLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BQuotationLine` ADD CONSTRAINT `LubBayB2BQuotationLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BPayment` ADD CONSTRAINT `LubBayB2BPayment_quotationId_fkey` FOREIGN KEY (`quotationId`) REFERENCES `LubBayB2BQuotation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BPayment` ADD CONSTRAINT `LubBayB2BPayment_modeId_fkey` FOREIGN KEY (`modeId`) REFERENCES `PaymentMode`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BPayment` ADD CONSTRAINT `LubBayB2BPayment_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BPayment` ADD CONSTRAINT `LubBayB2BPayment_cancelledBy_fkey` FOREIGN KEY (`cancelledBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrder` ADD CONSTRAINT `LubBayB2BOrder_quotationId_fkey` FOREIGN KEY (`quotationId`) REFERENCES `LubBayB2BQuotation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrder` ADD CONSTRAINT `LubBayB2BOrder_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `LubBayB2BClient`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrder` ADD CONSTRAINT `LubBayB2BOrder_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrder` ADD CONSTRAINT `LubBayB2BOrder_decidedBy_fkey` FOREIGN KEY (`decidedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrderLine` ADD CONSTRAINT `LubBayB2BOrderLine_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `LubBayB2BOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrderLine` ADD CONSTRAINT `LubBayB2BOrderLine_itemId_fkey` FOREIGN KEY (`itemId`) REFERENCES `Item`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrderLine` ADD CONSTRAINT `LubBayB2BOrderLine_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrderPick` ADD CONSTRAINT `LubBayB2BOrderPick_lineId_fkey` FOREIGN KEY (`lineId`) REFERENCES `LubBayB2BOrderLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LubBayB2BOrderPick` ADD CONSTRAINT `LubBayB2BOrderPick_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `LubBayBatch`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

