-- AlterTable
ALTER TABLE `OrderReception` ADD COLUMN `amount` DECIMAL(18, 2) NULL,
    ADD COLUMN `deliveredOn` DATE NULL,
    ADD COLUMN `driverName` VARCHAR(191) NULL,
    ADD COLUMN `plate` VARCHAR(64) NULL,
    ADD COLUMN `poNumber` VARCHAR(64) NULL,
    ADD COLUMN `supplierId` VARCHAR(191) NULL,
    ADD COLUMN `unitPrice` DECIMAL(18, 2) NULL,
    MODIFY `loadingOrderId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `CuveTransaction` MODIFY `type` ENUM('received', 'sold', 'adjusted') NOT NULL DEFAULT 'received';

-- CreateTable
CREATE TABLE `TankDip` (
    `id` VARCHAR(191) NOT NULL,
    `cuveId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `shiftSiteId` VARCHAR(191) NULL,
    `level` DECIMAL(18, 2) NOT NULL,
    `note` TEXT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `updatedBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `TankDip_cuveId_day_idx`(`cuveId`, `day`),
    INDEX `TankDip_day_idx`(`day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `OrderReception` ADD CONSTRAINT `OrderReception_supplierId_fkey` FOREIGN KEY (`supplierId`) REFERENCES `Supplier`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TankDip` ADD CONSTRAINT `TankDip_cuveId_fkey` FOREIGN KEY (`cuveId`) REFERENCES `TblCuve`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TankDip` ADD CONSTRAINT `TankDip_shiftSiteId_fkey` FOREIGN KEY (`shiftSiteId`) REFERENCES `TblShiftSite`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TankDip` ADD CONSTRAINT `TankDip_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TankDip` ADD CONSTRAINT `TankDip_updatedBy_fkey` FOREIGN KEY (`updatedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

