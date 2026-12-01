-- CreateTable
CREATE TABLE `CompanyOfficeRole` (
    `officeId` VARCHAR(191) NOT NULL,
    `roleId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `CompanyOfficeRole_roleId_idx`(`roleId`),
    PRIMARY KEY (`officeId`, `roleId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `CompanyOfficeRole` ADD CONSTRAINT `CompanyOfficeRole_officeId_fkey` FOREIGN KEY (`officeId`) REFERENCES `CompanyOffice`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CompanyOfficeRole` ADD CONSTRAINT `CompanyOfficeRole_roleId_fkey` FOREIGN KEY (`roleId`) REFERENCES `Role`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

