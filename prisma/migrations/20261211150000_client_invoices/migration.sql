-- AlterTable
ALTER TABLE `Client` ADD COLUMN `creditLimit` DECIMAL(18, 2) NULL,
    ADD COLUMN `overdueDays` INTEGER NULL,
    ADD COLUMN `paymentDays` INTEGER NULL,
    ADD COLUMN `termsSetAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `CardSetting` ADD COLUMN `invoiced` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `GeneralTransaction` ADD COLUMN `invoiceId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `ApprovalDecision` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE') NOT NULL;

-- AlterTable
ALTER TABLE `ApprovalLink` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE') NOT NULL;

-- AlterTable
ALTER TABLE `ModuleApprover` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_B2B', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE') NOT NULL;

-- CreateTable
CREATE TABLE `ClientInvoice` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceNo` VARCHAR(64) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `periodFrom` DATE NOT NULL,
    `periodTo` DATE NOT NULL,
    `issuedOn` DATE NOT NULL,
    `total` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `discount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `subsidy` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `paidAmount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `paidAt` DATETIME(3) NULL,
    `dueOn` DATE NULL,
    `overdueOn` DATE NULL,
    `status` ENUM('pending', 'approved', 'rejected', 'cancelled') NOT NULL DEFAULT 'pending',
    `approvalStep` INTEGER NOT NULL DEFAULT 0,
    `decidedAt` DATETIME(3) NULL,
    `closeReason` TEXT NULL,
    `note` TEXT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ClientInvoice_invoiceNo_key`(`invoiceNo`),
    INDEX `ClientInvoice_clientId_status_idx`(`clientId`, `status`),
    INDEX `ClientInvoice_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `ClientInvoice_issuedOn_idx`(`issuedOn`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ClientInvoiceLine` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `kind` ENUM('card', 'credit', 'service') NOT NULL,
    `transactionId` VARCHAR(191) NULL,
    `oldServiceId` INTEGER NULL,
    `saleDate` DATETIME(3) NOT NULL,
    `siteName` VARCHAR(191) NULL,
    `plate` VARCHAR(64) NULL,
    `card` VARCHAR(64) NULL,
    `product` VARCHAR(191) NOT NULL,
    `quantity` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `unitPrice` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `amount` DECIMAL(18, 2) NOT NULL,
    `discount` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `subsidy` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `rejected` BOOLEAN NOT NULL DEFAULT false,
    `rejectComment` TEXT NULL,
    `rejectedBy` VARCHAR(191) NULL,
    `rejectedAt` DATETIME(3) NULL,

    INDEX `ClientInvoiceLine_invoiceId_idx`(`invoiceId`),
    INDEX `ClientInvoiceLine_transactionId_idx`(`transactionId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ClientInvoicePayment` (
    `id` VARCHAR(191) NOT NULL,
    `paymentNo` VARCHAR(32) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `source` ENUM('account', 'wallet') NOT NULL,
    `accountId` VARCHAR(191) NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `toWallet` DECIMAL(18, 2) NOT NULL DEFAULT 0,
    `paidOn` DATE NOT NULL,
    `reference` VARCHAR(191) NULL,
    `documentUrl` VARCHAR(500) NULL,
    `note` TEXT NULL,
    `walletTransactionId` VARCHAR(191) NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ClientInvoicePayment_paymentNo_key`(`paymentNo`),
    INDEX `ClientInvoicePayment_clientId_paidOn_idx`(`clientId`, `paidOn`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ClientInvoiceAllocation` (
    `id` VARCHAR(191) NOT NULL,
    `paymentId` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ClientInvoiceAllocation_paymentId_idx`(`paymentId`),
    INDEX `ClientInvoiceAllocation_invoiceId_idx`(`invoiceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `GeneralTransaction_invoiceId_idx` ON `GeneralTransaction`(`invoiceId`);

-- CreateIndex
CREATE INDEX `GeneralTransaction_clientId_invoiceId_idx` ON `GeneralTransaction`(`clientId`, `invoiceId`);

-- AddForeignKey
ALTER TABLE `GeneralTransaction` ADD CONSTRAINT `GeneralTransaction_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `ClientInvoice`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoice` ADD CONSTRAINT `ClientInvoice_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoice` ADD CONSTRAINT `ClientInvoice_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoiceLine` ADD CONSTRAINT `ClientInvoiceLine_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `ClientInvoice`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoiceLine` ADD CONSTRAINT `ClientInvoiceLine_rejectedBy_fkey` FOREIGN KEY (`rejectedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoicePayment` ADD CONSTRAINT `ClientInvoicePayment_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoicePayment` ADD CONSTRAINT `ClientInvoicePayment_accountId_fkey` FOREIGN KEY (`accountId`) REFERENCES `CompanyAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoicePayment` ADD CONSTRAINT `ClientInvoicePayment_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoiceAllocation` ADD CONSTRAINT `ClientInvoiceAllocation_paymentId_fkey` FOREIGN KEY (`paymentId`) REFERENCES `ClientInvoicePayment`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ClientInvoiceAllocation` ADD CONSTRAINT `ClientInvoiceAllocation_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `ClientInvoice`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;


-- Postpay and Loyalty cards are billed on invoices; Prepay ones are paid ahead.
UPDATE `CardSetting` s JOIN `CardType` t ON t.id = s.cardTypeId SET s.invoiced = 1 WHERE t.name IN ('Postpay', 'Loyality', 'Loyalty');
