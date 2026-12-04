-- LubBay stock is held in the unit it was bought in: a pack is its own
-- product (10 cartons stay 10 cartons). Until now batches, picks, site stock
-- and the ledger were kept in the base unit (quantity × factor); this turns
-- every one back into the batch's own unit, using the factor its receipt line
-- copied. Only a sale will convert through the base unit.

-- 1. Each batch learns its unit; its quantities and cost become per unit.
ALTER TABLE `LubBayBatch` ADD COLUMN `itemUnitId` VARCHAR(191) NULL;

UPDATE `LubBayBatch` b
JOIN `LubBayReceiptLine` l ON l.`id` = b.`receiptLineId`
SET b.`itemUnitId` = l.`itemUnitId`,
    b.`received` = b.`received` / l.`factor`,
    b.`onHand` = b.`onHand` / l.`factor`,
    b.`unitCost` = COALESCE(l.`unitPrice`, b.`unitCost` * l.`factor`);

-- 2. The ledger, picks and site stock: in the unit of the batch they touch.
UPDATE `LubBayStockMove` m
JOIN `LubBayBatch` b ON b.`id` = m.`batchId`
JOIN `LubBayReceiptLine` l ON l.`id` = b.`receiptLineId`
SET m.`quantity` = m.`quantity` / l.`factor`;

UPDATE `LubBayTransferPick` p
JOIN `LubBayBatch` b ON b.`id` = p.`batchId`
JOIN `LubBayReceiptLine` l ON l.`id` = b.`receiptLineId`
SET p.`quantity` = p.`quantity` / l.`factor`,
    p.`received` = p.`received` / l.`factor`;

UPDATE `LubBaySiteStock` s
JOIN `LubBayBatch` b ON b.`id` = s.`batchId`
JOIN `LubBayReceiptLine` l ON l.`id` = b.`receiptLineId`
SET s.`quantity` = s.`quantity` / l.`factor`;

-- 3. What arrived on a transfer line: in the line's own unit.
UPDATE `LubBayTransferLine`
SET `receivedQuantity` = `receivedQuantity` / `factor`
WHERE `receivedQuantity` IS NOT NULL;

-- 4. A receipt line's cost is its U.P: per unit held.
UPDATE `LubBayReceiptLine` SET `unitCost` = `unitPrice` WHERE `unitPrice` IS NOT NULL;
UPDATE `LubBayReceiptLine` SET `unitCost` = `unitCost` * `factor` WHERE `unitPrice` IS NULL AND `unitCost` IS NOT NULL;

ALTER TABLE `LubBayBatch` MODIFY `itemUnitId` VARCHAR(191) NOT NULL;

-- CreateIndex
CREATE INDEX `LubBayBatch_itemUnitId_expirationDate_idx` ON `LubBayBatch`(`itemUnitId`, `expirationDate`);

-- AddForeignKey
ALTER TABLE `LubBayBatch` ADD CONSTRAINT `LubBayBatch_itemUnitId_fkey` FOREIGN KEY (`itemUnitId`) REFERENCES `ItemUnit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
