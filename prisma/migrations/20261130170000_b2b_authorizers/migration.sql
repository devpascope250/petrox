-- AlterTable
ALTER TABLE `Authorizers` ADD COLUMN `forReExport` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `forTransfer` BOOLEAN NOT NULL DEFAULT false,
    MODIFY `type` ENUM('LOADING_ORDER', 'B2B_ORDER') NOT NULL;

-- CreateTable
CREATE TABLE `B2BOrderAuthorizer` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `authorizerId` VARCHAR(191) NOT NULL,
    `level` INTEGER NOT NULL,
    `roleName` VARCHAR(191) NOT NULL,
    `signatureUrl` VARCHAR(191) NOT NULL,
    `signedName` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `B2BOrderAuthorizer_orderId_idx`(`orderId`),
    INDEX `B2BOrderAuthorizer_userId_idx`(`userId`),
    INDEX `B2BOrderAuthorizer_authorizerId_idx`(`authorizerId`),
    UNIQUE INDEX `B2BOrderAuthorizer_orderId_userId_key`(`orderId`, `userId`),
    UNIQUE INDEX `B2BOrderAuthorizer_orderId_authorizerId_key`(`orderId`, `authorizerId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `B2BOrderAuthorizer` ADD CONSTRAINT `B2BOrderAuthorizer_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `B2BOrder`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `B2BOrderAuthorizer` ADD CONSTRAINT `B2BOrderAuthorizer_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `B2BOrderAuthorizer` ADD CONSTRAINT `B2BOrderAuthorizer_authorizerId_fkey` FOREIGN KEY (`authorizerId`) REFERENCES `Authorizers`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

