-- LubBay stock is now counted in the item's base measure (litres, pieces) on the
-- pack it came in, not in packs (rule of 2026-12-10). Stock already held is
-- converted once by its pack's factor: 10 on a 12X1L carton becomes 120.
-- Batch costs become per base unit. Document lines (receipt, transfer, sale)
-- keep their typed quantities in packs; `baseQuantity` already holds the rest.
-- Batches of packs opened by a sale before this (origin packOpen) are already
-- on the smaller unit, in its terms, and are converted by its factor like any other.

UPDATE `LubBaySiteStock` s
  JOIN `LubBayBatch` b ON b.`id` = s.`batchId`
  JOIN `ItemUnit` u ON u.`id` = b.`itemUnitId`
  SET s.`quantity` = s.`quantity` * u.`factorialValue`
  WHERE u.`factorialValue` <> 1;

UPDATE `LubBayStockMove` m
  JOIN `LubBayBatch` b ON b.`id` = m.`batchId`
  JOIN `ItemUnit` u ON u.`id` = b.`itemUnitId`
  SET m.`quantity` = m.`quantity` * u.`factorialValue`
  WHERE u.`factorialValue` <> 1;

UPDATE `LubBayTransferPick` p
  JOIN `LubBayBatch` b ON b.`id` = p.`batchId`
  JOIN `ItemUnit` u ON u.`id` = b.`itemUnitId`
  SET p.`quantity` = p.`quantity` * u.`factorialValue`,
      p.`received` = p.`received` * u.`factorialValue`
  WHERE u.`factorialValue` <> 1;

UPDATE `LubBaySalePick` p
  JOIN `LubBayBatch` b ON b.`id` = p.`batchId`
  JOIN `ItemUnit` u ON u.`id` = b.`itemUnitId`
  SET p.`quantity` = p.`quantity` * u.`factorialValue`
  WHERE u.`factorialValue` <> 1;

UPDATE `LubBayCountLine` l
  JOIN `ItemUnit` u ON u.`id` = l.`itemUnitId`
  SET l.`theory` = l.`theory` * u.`factorialValue`,
      l.`physical` = l.`physical` * u.`factorialValue`,
      l.`ebm` = l.`ebm` * u.`factorialValue`
  WHERE u.`factorialValue` <> 1;

-- Last: the joins above read the batch's unit, not its quantities.
UPDATE `LubBayBatch` b
  JOIN `ItemUnit` u ON u.`id` = b.`itemUnitId`
  SET b.`received` = b.`received` * u.`factorialValue`,
      b.`onHand` = b.`onHand` * u.`factorialValue`,
      b.`unitCost` = b.`unitCost` / u.`factorialValue`
  WHERE u.`factorialValue` <> 1;
