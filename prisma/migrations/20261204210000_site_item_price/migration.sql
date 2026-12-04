-- CreateTable
CREATE TABLE `SiteItemPrice` (
    `id` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `itemUnitId` VARCHAR(191) NOT NULL,
    `price` DECIMAL(18, 2) NOT NULL,
    `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SiteItemPrice_siteId_itemUnitId_status_idx`(`siteId`, `itemUnitId`, `status`),
    INDEX `SiteItemPrice_itemUnitId_idx`(`itemUnitId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `SiteItemPrice` ADD CONSTRAINT `SiteItemPrice_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `TblSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SiteItemPrice` ADD CONSTRAINT `SiteItemPrice_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SiteItemPrice` ADD CONSTRAINT `SiteItemPrice_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

