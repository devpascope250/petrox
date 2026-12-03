-- AlterTable
ALTER TABLE `LubBayStockMove` MODIFY `kind` ENUM('receipt', 'transferOut', 'transferIn', 'transferShort', 'transferReturn', 'sale') NOT NULL;

