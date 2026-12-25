-- The rig and driver as they were when a trip or loading order was raised.
-- Columns only: existing rows are filled by `pnpm trips:rig-snapshot --apply`.

-- AlterTable
ALTER TABLE `Nomination` ADD COLUMN `rigPlate` VARCHAR(191) NULL,
    ADD COLUMN `rigTrailer` VARCHAR(191) NULL,
    ADD COLUMN `rigTruckNumber` VARCHAR(191) NULL,
    ADD COLUMN `rigModel` VARCHAR(191) NULL,
    ADD COLUMN `rigCapacity` DECIMAL(18, 2) NULL,
    ADD COLUMN `rigDriverName` VARCHAR(191) NULL,
    ADD COLUMN `rigDriverLicence` VARCHAR(191) NULL,
    ADD COLUMN `rigDriverPassport` VARCHAR(191) NULL,
    ADD COLUMN `rigTransporterId` VARCHAR(191) NULL,
    ADD COLUMN `rigTransporterName` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `LoadingOrder` ADD COLUMN `rigPlate` VARCHAR(191) NULL,
    ADD COLUMN `rigTrailer` VARCHAR(191) NULL,
    ADD COLUMN `rigTruckNumber` VARCHAR(191) NULL,
    ADD COLUMN `rigModel` VARCHAR(191) NULL,
    ADD COLUMN `rigCapacity` DECIMAL(18, 2) NULL,
    ADD COLUMN `rigDriverName` VARCHAR(191) NULL,
    ADD COLUMN `rigDriverLicence` VARCHAR(191) NULL,
    ADD COLUMN `rigDriverPassport` VARCHAR(191) NULL,
    ADD COLUMN `rigTransporterId` VARCHAR(191) NULL,
    ADD COLUMN `rigTransporterName` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX `Nomination_rigTransporterId_idx` ON `Nomination`(`rigTransporterId`);

-- CreateIndex
CREATE INDEX `Nomination_rigPlate_idx` ON `Nomination`(`rigPlate`);

-- CreateIndex
CREATE INDEX `LoadingOrder_rigTransporterId_idx` ON `LoadingOrder`(`rigTransporterId`);
