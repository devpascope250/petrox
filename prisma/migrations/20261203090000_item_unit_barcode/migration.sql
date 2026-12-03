-- AlterTable
ALTER TABLE `ItemUnit` ADD COLUMN `barcode` VARCHAR(64) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `ItemUnit_barcode_key` ON `ItemUnit`(`barcode`);
