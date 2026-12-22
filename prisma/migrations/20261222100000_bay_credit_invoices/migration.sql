-- LubBay credit sales go on client invoices.
ALTER TABLE `ClientInvoiceLine` MODIFY `kind` ENUM('card', 'credit', 'service', 'bay') NOT NULL,
    ADD COLUMN `baySaleId` VARCHAR(191) NULL;
ALTER TABLE `LubBaySale` ADD COLUMN `invoiceId` VARCHAR(191) NULL;

CREATE INDEX `ClientInvoiceLine_baySaleId_idx` ON `ClientInvoiceLine`(`baySaleId`);
CREATE INDEX `LubBaySale_invoiceId_idx` ON `LubBaySale`(`invoiceId`);

ALTER TABLE `ClientInvoiceLine` ADD CONSTRAINT `ClientInvoiceLine_baySaleId_fkey` FOREIGN KEY (`baySaleId`) REFERENCES `LubBaySale`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `LubBaySale` ADD CONSTRAINT `LubBaySale_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `ClientInvoice`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
