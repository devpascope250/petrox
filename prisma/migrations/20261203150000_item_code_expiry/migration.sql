-- AlterTable
ALTER TABLE `Item` ADD COLUMN `expirationDate` DATE NULL,
    ADD COLUMN `itemCode` VARCHAR(64) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Item_itemCode_key` ON `Item`(`itemCode`);

