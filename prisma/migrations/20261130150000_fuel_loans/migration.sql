-- AlterTable
ALTER TABLE `B2BOrder` ADD COLUMN `supplierId` VARCHAR(191) NULL,
    MODIFY `type` ENUM('transfer', 'reExport', 'lend', 'repay') NOT NULL;

-- AlterTable
ALTER TABLE `B2BOrderLine` ADD COLUMN `settlesReceiptId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `CentralStock` ADD COLUMN `recoversLineId` VARCHAR(191) NULL,
    MODIFY `receiptType` ENUM('import', 'gain', 'transfer', 'borrow', 'recovery') NULL;

-- CreateIndex
CREATE INDEX `B2BOrder_supplierId_idx` ON `B2BOrder`(`supplierId`);

-- CreateIndex
CREATE INDEX `B2BOrderLine_settlesReceiptId_idx` ON `B2BOrderLine`(`settlesReceiptId`);

-- CreateIndex
CREATE INDEX `CentralStock_recoversLineId_idx` ON `CentralStock`(`recoversLineId`);

-- AddForeignKey
ALTER TABLE `CentralStock` ADD CONSTRAINT `CentralStock_recoversLineId_fkey` FOREIGN KEY (`recoversLineId`) REFERENCES `B2BOrderLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `B2BOrder` ADD CONSTRAINT `B2BOrder_supplierId_fkey` FOREIGN KEY (`supplierId`) REFERENCES `Supplier`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `B2BOrderLine` ADD CONSTRAINT `B2BOrderLine_settlesReceiptId_fkey` FOREIGN KEY (`settlesReceiptId`) REFERENCES `CentralStock`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

