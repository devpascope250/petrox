-- Approvals: cash reports, loading orders, B2B Transfer/Re-Export and B2B credit join the Approvals page;
-- loading-order and B2B steps are set there (ApprovalStep) and signed by named people.

-- DropForeignKey
ALTER TABLE `B2BOrderAuthorizer` DROP FOREIGN KEY `B2BOrderAuthorizer_authorizerId_fkey`;

-- DropForeignKey
ALTER TABLE `LoadingOrderAuthorizer` DROP FOREIGN KEY `LoadingOrderAuthorizer_authorizerId_fkey`;

-- AlterTable
ALTER TABLE `ApprovalDecision` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE', 'CASH_REPORT', 'LOADING_ORDER', 'B2B_TRANSFER', 'B2B_RE_EXPORT', 'B2B_CREDIT') NOT NULL;

-- AlterTable
ALTER TABLE `ApprovalLink` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE', 'CASH_REPORT', 'LOADING_ORDER', 'B2B_TRANSFER', 'B2B_RE_EXPORT', 'B2B_CREDIT') NOT NULL;

-- AlterTable
ALTER TABLE `B2BOrderAuthorizer` MODIFY `authorizerId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `LoadingOrderAuthorizer` ADD COLUMN `step` INTEGER NULL,
    ADD COLUMN `stepName` VARCHAR(64) NULL,
    MODIFY `authorizerId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `ModuleApprover` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE', 'CASH_REPORT', 'LOADING_ORDER', 'B2B_TRANSFER', 'B2B_RE_EXPORT', 'B2B_CREDIT') NOT NULL;

-- CreateTable
CREATE TABLE `ApprovalStep` (
    `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE', 'CASH_REPORT', 'LOADING_ORDER', 'B2B_TRANSFER', 'B2B_RE_EXPORT', 'B2B_CREDIT') NOT NULL,
    `step` INTEGER NOT NULL,
    `name` VARCHAR(64) NOT NULL,
    `updatedBy` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`type`, `step`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `B2BOrderAuthorizer_orderId_level_key` ON `B2BOrderAuthorizer`(`orderId`, `level`);

-- CreateIndex
CREATE UNIQUE INDEX `LoadingOrderAuthorizer_loadingOrderId_step_key` ON `LoadingOrderAuthorizer`(`loadingOrderId`, `step`);

-- AddForeignKey
ALTER TABLE `LoadingOrderAuthorizer` ADD CONSTRAINT `LoadingOrderAuthorizer_authorizerId_fkey` FOREIGN KEY (`authorizerId`) REFERENCES `Authorizers`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `B2BOrderAuthorizer` ADD CONSTRAINT `B2BOrderAuthorizer_authorizerId_fkey` FOREIGN KEY (`authorizerId`) REFERENCES `Authorizers`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
