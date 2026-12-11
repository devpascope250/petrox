-- AlterTable
ALTER TABLE `FuelSale` ADD COLUMN `discountUnit` ENUM('percent', 'perLitre') NOT NULL DEFAULT 'percent';

-- AlterTable
ALTER TABLE `Discount` ADD COLUMN `unit` ENUM('percent', 'perLitre') NOT NULL DEFAULT 'percent',
    MODIFY `value` DECIMAL(12, 2) NOT NULL;

-- AlterTable
ALTER TABLE `RangingDiscount` MODIFY `rate` DECIMAL(12, 2) NOT NULL;

-- AlterTable
ALTER TABLE `GeneralTransaction` ADD COLUMN `discountUnit` ENUM('percent', 'perLitre') NOT NULL DEFAULT 'percent';

