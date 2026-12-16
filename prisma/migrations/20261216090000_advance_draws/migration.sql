-- Invoice Payment → Use Advance → Manual Selection: the money-in a money-out draws from.
ALTER TABLE `walletTransaction` ADD COLUMN `advanceOfId` VARCHAR(191) NULL;

CREATE INDEX `walletTransaction_advanceOfId_idx` ON `walletTransaction`(`advanceOfId`);

ALTER TABLE `walletTransaction` ADD CONSTRAINT `walletTransaction_advanceOfId_fkey` FOREIGN KEY (`advanceOfId`) REFERENCES `walletTransaction`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
