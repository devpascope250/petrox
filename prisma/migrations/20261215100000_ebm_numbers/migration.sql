-- The EBM (tax) receipt number can be written on every sale: POS sales had it, bay and web fuel sales get it.
-- AlterTable
ALTER TABLE `FuelSale` ADD COLUMN `ebmSlipNo` VARCHAR(64) NULL;

-- AlterTable
ALTER TABLE `LubBaySale` ADD COLUMN `ebmSlipNo` VARCHAR(64) NULL;

-- CreateIndex
CREATE INDEX `FuelSale_ebmSlipNo_idx` ON `FuelSale`(`ebmSlipNo`);

-- CreateIndex
CREATE INDEX `GeneralTransaction_ebmSlipNo_idx` ON `GeneralTransaction`(`ebmSlipNo`);

-- CreateIndex
CREATE INDEX `LubBaySale_ebmSlipNo_idx` ON `LubBaySale`(`ebmSlipNo`);

