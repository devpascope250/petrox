-- AlterTable
ALTER TABLE `B2BOrder` ADD COLUMN `documentNo` VARCHAR(191) NULL,
    ADD COLUMN `driverName` VARCHAR(191) NULL,
    ADD COLUMN `driverPhone` VARCHAR(191) NULL,
    ADD COLUMN `sealsCount` INTEGER NULL;

-- CreateIndex
CREATE UNIQUE INDEX `B2BOrder_documentNo_key` ON `B2BOrder`(`documentNo`);

