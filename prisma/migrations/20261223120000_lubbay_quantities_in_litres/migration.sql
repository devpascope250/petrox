-- AlterTable
ALTER TABLE `LubBayAdjustment` MODIFY `quantity` DECIMAL(18, 6) NOT NULL;

-- AlterTable
ALTER TABLE `LubBayReceiptLine` MODIFY `quantity` DECIMAL(18, 6) NOT NULL;

-- AlterTable
ALTER TABLE `LubBayRequisitionLine` MODIFY `quantity` DECIMAL(18, 6) NOT NULL,
    MODIFY `approvedQuantity` DECIMAL(18, 6) NULL;

-- AlterTable
ALTER TABLE `LubBayTransferLine` MODIFY `quantity` DECIMAL(18, 6) NOT NULL,
    MODIFY `receivedQuantity` DECIMAL(18, 6) NULL;

-- AlterTable
ALTER TABLE `LubBayTransferReturnLine` MODIFY `quantity` DECIMAL(18, 6) NOT NULL,
    MODIFY `receivedQuantity` DECIMAL(18, 6) NULL;



-- Quantities are typed and shown in litres (pieces) since 2026-12-23; the pack count is
-- only litres ÷ factor. Lines carried over from the old system (which stored litres) were
-- rounded to 2 decimals of a pack (22 L of 12X1L → 1.83, which reads back as 21.96 L):
-- worked out again from the litres they hold. The litres themselves never change.
UPDATE `LubBayTransferLine`
SET `receivedQuantity` = CASE WHEN `receivedQuantity` = `quantity` THEN ROUND(`baseQuantity` / `factor`, 6) ELSE `receivedQuantity` END,
    `quantity` = ROUND(`baseQuantity` / `factor`, 6)
WHERE `factor` > 0 AND ABS(`quantity` * `factor` - `baseQuantity`) > 0.005;

UPDATE `LubBayReceiptLine`
SET `quantity` = ROUND(`baseQuantity` / `factor`, 6)
WHERE `factor` > 0 AND ABS(`quantity` * `factor` - `baseQuantity`) > 0.005;
