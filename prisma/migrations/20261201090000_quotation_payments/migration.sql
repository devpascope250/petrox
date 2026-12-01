-- AlterTable
ALTER TABLE `Quotation` ADD COLUMN `paymentConfirmedAt` DATETIME(3) NULL,
    ADD COLUMN `paymentConfirmedBy` VARCHAR(191) NULL,
    MODIFY `status` ENUM('draft', 'sent', 'accepted', 'rejected', 'cancelled', 'paymentConfirmed') NOT NULL DEFAULT 'draft';

-- CreateTable
CREATE TABLE `PaymentMode` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `description` VARCHAR(191) NULL,
    `requiresReference` BOOLEAN NOT NULL DEFAULT true,
    `status` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `PaymentMode_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `QuotationPayment` (
    `id` VARCHAR(191) NOT NULL,
    `quotationId` VARCHAR(191) NOT NULL,
    `kind` ENUM('payment', 'credit', 'creditRepayment') NOT NULL,
    `status` ENUM('recorded', 'pendingApproval', 'approved', 'rejected', 'cancelled') NOT NULL,
    `modeId` VARCHAR(191) NULL,
    `modeName` VARCHAR(191) NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `currencyCode` VARCHAR(191) NULL,
    `paidOn` DATE NOT NULL,
    `reference` VARCHAR(191) NULL,
    `proofUrl` VARCHAR(191) NULL,
    `dueDate` DATE NULL,
    `note` TEXT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `decidedBy` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `decisionComment` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `QuotationPayment_quotationId_kind_status_idx`(`quotationId`, `kind`, `status`),
    INDEX `QuotationPayment_modeId_idx`(`modeId`),
    INDEX `QuotationPayment_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Quotation` ADD CONSTRAINT `Quotation_paymentConfirmedBy_fkey` FOREIGN KEY (`paymentConfirmedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PaymentMode` ADD CONSTRAINT `PaymentMode_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `QuotationPayment` ADD CONSTRAINT `QuotationPayment_quotationId_fkey` FOREIGN KEY (`quotationId`) REFERENCES `Quotation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `QuotationPayment` ADD CONSTRAINT `QuotationPayment_modeId_fkey` FOREIGN KEY (`modeId`) REFERENCES `PaymentMode`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `QuotationPayment` ADD CONSTRAINT `QuotationPayment_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `QuotationPayment` ADD CONSTRAINT `QuotationPayment_decidedBy_fkey` FOREIGN KEY (`decidedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

