-- LubBay records every quantity and price as typed (litres, pieces, kg) since 2026-12-23,
-- as the old system did: the pack (12X1L) is only a label and no figure is ever converted
-- by its size. What was kept per pack is put back in the measure it is held in:
--   quantities → the litres / pieces they stood for (each line already wrote them down);
--   prices     → per litre / piece (pack price ÷ pack size: 78,052.44 per 12X1L → 6,504.37,
--                the old system's own figure);
-- and each line's factor becomes 1, so nothing can multiply by it again. Totals never change.

-- Order Pricing (P.Price, U/S.Price) and Site Pricing, per pack → per litre / piece.
UPDATE `LubBayOrderPrice` p JOIN `ItemUnit` u ON u.`id` = p.`itemUnitId`
SET p.`price` = ROUND(p.`price` / u.`factorialValue`, 2),
    p.`sellingPrice` = ROUND(p.`sellingPrice` / u.`factorialValue`, 2)
WHERE u.`factorialValue` > 1;

UPDATE `SiteItemPrice` p JOIN `ItemUnit` u ON u.`id` = p.`itemUnitId`
SET p.`price` = ROUND(p.`price` / u.`factorialValue`, 2),
    p.`purchasePrice` = ROUND(p.`purchasePrice` / u.`factorialValue`, 2)
WHERE u.`factorialValue` > 1;

-- P.O / receipt lines: litres, U.P and cost per litre (their total stays quantity × U.P).
UPDATE `LubBayReceiptLine`
SET `quantity` = `baseQuantity`,
    `unitPrice` = ROUND(`unitPrice` / `factor`, 2),
    `unitCost` = ROUND(`unitCost` / `factor`, 4),
    `factor` = 1
WHERE `factor` > 1;

-- Transfers and returns: what was sent and what arrived, in litres (all of it when all arrived).
UPDATE `LubBayTransferLine`
SET `receivedQuantity` = CASE WHEN `receivedQuantity` IS NULL THEN NULL
                              WHEN `receivedQuantity` = `quantity` THEN `baseQuantity`
                              ELSE ROUND(`receivedQuantity` * `factor`, 2) END,
    `quantity` = `baseQuantity`,
    `factor` = 1
WHERE `factor` > 1;

UPDATE `LubBayTransferReturnLine`
SET `receivedQuantity` = CASE WHEN `receivedQuantity` IS NULL THEN NULL
                              WHEN `receivedQuantity` = `quantity` THEN `baseQuantity`
                              ELSE ROUND(`receivedQuantity` * `factor`, 2) END,
    `quantity` = `baseQuantity`,
    `factor` = 1
WHERE `factor` > 1;

-- Requisitions: asked and approved, in litres.
UPDATE `LubBayRequisitionLine`
SET `quantity` = ROUND(`quantity` * `factor`, 2),
    `approvedQuantity` = ROUND(`approvedQuantity` * `factor`, 2),
    `factor` = 1
WHERE `factor` > 1;

-- Adjustments: litres, cost per litre.
UPDATE `LubBayAdjustment`
SET `quantity` = `baseQuantity`,
    `unitCost` = ROUND(`unitCost` / `factor`, 2),
    `factor` = 1
WHERE `factor` > 1;

-- Sales: what was sold in litres at the price per litre (the line's total is unchanged).
UPDATE `LubBaySaleLine`
SET `quantity` = ROUND(`quantity` * `factor`, 2),
    `unitPrice` = ROUND(`unitPrice` / `factor`, 2),
    `factor` = 1
WHERE `factor` > 1;
