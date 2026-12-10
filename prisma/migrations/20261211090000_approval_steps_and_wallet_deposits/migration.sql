-- AlterTable
ALTER TABLE `Requisition` ADD COLUMN `approvalStep` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `ModuleApprover` ADD COLUMN `step` INTEGER NOT NULL DEFAULT 1,
    MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION') NOT NULL;

-- CreateTable
CREATE TABLE `ApprovalDecision` (
    `id` VARCHAR(191) NOT NULL,
    `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION') NOT NULL,
    `documentId` VARCHAR(64) NOT NULL,
    `step` INTEGER NOT NULL,
    `stepName` VARCHAR(64) NOT NULL,
    `decision` ENUM('approved', 'rejected', 'changeRequested') NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `comment` TEXT NULL,
    `viaEmail` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ApprovalDecision_type_documentId_createdAt_idx`(`type`, `documentId`, `createdAt`),
    INDEX `ApprovalDecision_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovalLink` (
    `id` VARCHAR(191) NOT NULL,
    `tokenHash` CHAR(64) NOT NULL,
    `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION') NOT NULL,
    `documentId` VARCHAR(64) NOT NULL,
    `step` INTEGER NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ApprovalLink_tokenHash_key`(`tokenHash`),
    INDEX `ApprovalLink_type_documentId_idx`(`type`, `documentId`),
    INDEX `ApprovalLink_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WalletDeposit` (
    `id` VARCHAR(191) NOT NULL,
    `depositNo` VARCHAR(32) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `cardId` BIGINT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `paidAmount` DECIMAL(18, 2) NULL,
    `accountId` VARCHAR(191) NULL,
    `reference` VARCHAR(191) NULL,
    `documentRef` VARCHAR(191) NULL,
    `slipUrl` TEXT NULL,
    `paidOn` DATE NOT NULL,
    `note` TEXT NULL,
    `status` ENUM('pending', 'approved', 'rejected', 'cancelled') NOT NULL DEFAULT 'pending',
    `approvalStep` INTEGER NOT NULL DEFAULT 0,
    `decidedAt` DATETIME(3) NULL,
    `closeReason` TEXT NULL,
    `walletTransactionId` VARCHAR(191) NULL,
    `cardTransactionId` BIGINT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `WalletDeposit_depositNo_key`(`depositNo`),
    INDEX `WalletDeposit_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `WalletDeposit_clientId_idx`(`clientId`),
    INDEX `WalletDeposit_cardId_idx`(`cardId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `ModuleApprover_userId_type_step_key` ON `ModuleApprover`(`userId`, `type`, `step`);

-- DropIndex (after the new one: the user foreign key needs an index on userId)
DROP INDEX `ModuleApprover_userId_type_key` ON `ModuleApprover`;

-- AddForeignKey
ALTER TABLE `ApprovalDecision` ADD CONSTRAINT `ApprovalDecision_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalLink` ADD CONSTRAINT `ApprovalLink_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WalletDeposit` ADD CONSTRAINT `WalletDeposit_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WalletDeposit` ADD CONSTRAINT `WalletDeposit_cardId_fkey` FOREIGN KEY (`cardId`) REFERENCES `Card`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WalletDeposit` ADD CONSTRAINT `WalletDeposit_accountId_fkey` FOREIGN KEY (`accountId`) REFERENCES `CompanyAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WalletDeposit` ADD CONSTRAINT `WalletDeposit_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

